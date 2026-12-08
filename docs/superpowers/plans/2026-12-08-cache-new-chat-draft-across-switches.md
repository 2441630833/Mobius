# Cache New Chat Input Prompt Across Chat/Session/Window Switches

## Root cause

Users who open a New Chat, type a prompt, switch to another chat/session/window,
and jump back lose their typed prompt due to four interacting bugs across both
the Classic Workbench Chat (`vs/workbench/contrib/chat`) and the Agents/Sessions
window (`vs/sessions`):

1. **`ChatInputPart.setInputModel()` overwrites the cached new-chat draft before restoring it**
   (`vscode/src/vs/workbench/contrib/chat/browser/widget/input/chatInputPart.ts`):
   - When switching back to an empty chat (`chatSessionIsEmpty === true`) —
     whether returning to a fresh New Chat in `ChatViewPane` (relying on
     `_emptyInputState` / `chat.untitledInputState`) or switching back to an
     open empty `ChatEditor` tab (relying on `model.inputModel.state`) —
     `setInputModel()` calls `this._setEmptyModelState()` **before** registering
     the `autorun` that calls `_syncFromModel()` to restore the saved text into
     `this._inputEditor`.
   - Inside `_setEmptyModelState()`, `setPermissionLevel(...)` (always hit in
     Mobius Agent mode via `AutoApprove` and on any fresh empty session where
     `currentLevel === undefined`) and `setChatMode(...)` call
     `_syncInputStateToModel()`.
   - Because `this._inputEditor` still contains the previous chat's empty text
     (`''`), `_syncInputStateToModel()` overwrites **both**
     `this._emptyInputState` and `this._inputModel.state` with `inputText: ''`,
     destroying the cached draft before `_syncFromModel()` ever runs.
   - Additionally, `_syncTextDebounced` is not cancelled on flush, blur does not
     flush pending debounced edits, `dispose()` does not flush pending edits,
     `ChatWidget.saveState()` is a no-op, and `runNewChatAction`
     (`chatNewActions.ts:327`) unconditionally calls
     `widget.attachmentModel.clear(true)` after creating the new session, wiping
     any restored draft attachments.
2. **`ChatViewPane.showModel()` disposes the outgoing `modelRef` before flushing input**
   (`vscode/src/vs/workbench/contrib/chat/browser/widgetHosts/viewPane/chatViewPane.ts`):
   - `showModel()` sets `this.modelRef.value = undefined` at line 1018 before
     `this._widget.setModel(model)` flushes `inputPart` at line 1054. Any draft
     typed within the 150ms `_syncTextDebounced` window is lost when the
     outgoing model disposes.
3. **`NewChatInputWidget` in the Sessions window never persists `_draftState` to storage**
   (`vscode/src/vs/sessions/contrib/chat/browser/newChatInput.ts`):
   - `_updateDraftState()` only updates the in-memory `this._draftState` field
     and never writes to `storageService`.
   - When switching to another session, `SessionView.openSession()` replaces
     `this._currentView.value`, disposing `NewChatView` -> `NewChatWidget` ->
     `NewChatInputWidget` without ever calling `saveState()`.
   - Returning to New Chat mounts a fresh `NewChatInputWidget`, whose
     `_restoreState()` reads an empty `sessions.draftState` key.
   - Furthermore, both `NewChatWidget` (top-level new session) and
     `NewChatInSessionWidget` (new chat tab inside an existing session) share
     the same hardcoded `'sessions.draftState'` key instead of scoping
     in-session new-chat drafts by chat resource.
4. **`ChatView.dispose()` in the Sessions window drops `_modelRef` before flushing input**
   (`vscode/src/vs/sessions/contrib/chat/browser/chatView.ts`):
   - `_modelRef` is registered before `_widget` in the `DisposableStore`, so
     switching from an active `ChatView` with an unsent draft to `NewChatView`
     releases `_modelRef` before `inputPart` can flush.

## Goal

- Preserve typed new-chat prompts (and draft attachments/selections) whenever
  the user jumps to another chat, session, editor tab, or window and jumps back,
  in both Classic Workbench Chat (`ChatViewPane`, `ChatEditor`, auxiliary chat
  windows) and the Sessions/Agents window (`NewChatWidget`,
  `NewChatInSessionWidget`, `ChatView`).
- Flush debounced input immediately on blur, session switch, `onWillSaveState`,
  and widget disposal so even rapid switching (< 150ms after typing) never drops
  keystrokes.
- Clear the cached new-chat draft cleanly once the prompt is actually submitted,
  and avoid polluting Chat History with empty ghost local sessions.

## Non-goals

- Do not persist empty local sessions into `ChatSessionStore` history lists
  (avoid empty `"New Chat"` ghost entries).
- Do not change model-selection logic or default AutoApprove behavior in Mobius.
- Do not modify unrelated submodules or extensions.

## Tasks

1. [x] Fix `ChatInputPart`, `ChatWidget`, `ChatViewPane`, and `chatNewActions.ts`
   in Classic Workbench Chat:
   - `vscode/src/vs/workbench/contrib/chat/browser/widget/input/chatInputPart.ts`:
     - Safely export/revive attachments in `emptyInputState` (`toStorage`/`fromStorage`).
     - In `setInputModel()`: cancel `_syncTextDebounced` during outgoing flush,
       register the model->view `autorun` **before** calling
       `_setEmptyModelState()` so `model.state` / `_emptyInputState` is restored
       into `_inputEditor` and `_attachmentModel` first.
     - In `_syncInputStateToModel()`: cancel `_syncTextDebounced` and preserve
       existing `inputText`/`selections` if `_inputEditor` is not yet rendered.
     - In `onDidChangeModelContent`: skip scheduling `_syncTextDebounced` when
       `_isSyncingToOrFromInputModel` is true.
     - In `onDidBlurEditorText`: flush immediately if `_syncTextDebounced` is
       scheduled.
     - Add `override dispose()` to flush pending input state before disposal.
   - `vscode/src/vs/workbench/contrib/chat/browser/widget/chatWidget.ts`:
     - Flush `this.inputPart?.flushInputStateToModel()` in `saveState()`.
   - `vscode/src/vs/workbench/contrib/chat/browser/widgetHosts/viewPane/chatViewPane.ts`:
     - Call `this._widget?.inputPart.flushInputStateToModel()` in `showModel()`
       before `this.modelRef.value = undefined`.
   - `vscode/src/vs/workbench/contrib/chat/browser/actions/chatNewActions.ts`:
     - Only clear attachments in `runNewChatAction` when no cached draft
       (text or attachments) was restored or when `executeCommandContext?.inputValue`
       explicitly replaces the input.
2. [x] Fix Sessions window draft caching:
   - `vscode/src/vs/sessions/contrib/chat/browser/newChatInput.ts`:
     - Add optional `draftStorageKey?: string | IObservable<string | undefined>`
       (defaulting to `STORAGE_KEY_DRAFT_STATE = 'sessions.draftState'`).
     - Debounce `saveState()` (150ms) on content and attachment changes; flush
       immediately on editor blur, `storageService.onWillSaveState`, dynamic
       storage-key transitions, and `dispose()` (guarded by `_rendered && !_sending`
       so unrendered widgets or in-flight sends never clobber/re-save drafts).
     - Remove empty draft keys on empty save / `_clearDraftState()`, restore
       draft attachments safely, place cursor at end on restore, and re-persist
       draft if `sendRequest` fails.
   - `vscode/src/vs/sessions/contrib/chat/browser/newChatInSessionWidget.ts`:
     - Pass a chat-scoped reactive `draftStorageKey` derived from
       `activeSession.activeChat.resource` so in-session new chat tabs cache
       independently of the top-level New Chat draft.
   - `vscode/src/vs/sessions/contrib/chat/browser/chatView.ts`:
     - Flush `this._widget.inputPart.flushInputStateToModel()` in
       `ChatView.dispose()` before `super.dispose()`.
3. [x] Add focused unit tests covering both Classic Workbench and Sessions window
   draft persistence:
   - `vscode/src/vs/workbench/contrib/chat/test/browser/widget/input/chatInputDraftCaching.test.ts` (new)
   - `vscode/src/vs/sessions/contrib/chat/test/browser/newChatInputDraft.test.ts` (new)
4. [x] Run verification gate:
   - `npm --prefix vscode run typecheck-client` (0 errors)
   - `npm --prefix vscode run gulp transpile-client-esbuild`
   - Run new unit tests plus existing chat/sessions/continue browser tests via
     `node test/unit/browser/index.js --browser chromium-msedge --run ...`
   *(Verified: `typecheck-client` 0 errors, `transpile-client-esbuild` clean, 306 passing / 0 failing across `chatInputDraftCaching`, `newChatInputDraft`, `chatModelSelectionLogic`, `chatInputEditorContrib`, `newChatModelPicker`, `agentHostInputCompletions`, `sessionsManagementService`, and all 18 `continue` browser test suites.)*
5. [x] Commit cleanly in `vscode` submodule and root `Mobius` repository with
   UTF-8 safe commits and verify clean `git status --short`.

## Acceptance criteria

- Typing a prompt in a New Chat (Classic Workbench `ChatViewPane`, `ChatEditor`,
  or Sessions window `NewChatWidget` / `NewChatInSessionWidget`), switching to
  another chat/session/window, and jumping back restores the exact typed prompt
  (and attachments).
- Rapid switching within the 150ms debounce window still preserves the draft.
- Submitting the prompt clears the cached new-chat draft so subsequent new chats
  start clean.
- `npm --prefix vscode run typecheck-client` exits 0 with zero errors.
- All new and related browser unit tests pass.
- Clean UTF-8 commits in both `vscode` and root `Mobius` with clean `git status --short`.
