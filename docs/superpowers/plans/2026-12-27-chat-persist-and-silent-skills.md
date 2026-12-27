# Chat persistence on request completion/shutdown and silent skill warmup

## Root cause
1. `ChatServiceImpl.sendRequestToProvider` never persists the chat session when a request completes (`rawResponsePromise.finally`), relying only on periodic `storageService.onWillSaveState` flushes or model disposal.
2. `ChatSessionStore` sets `this.shuttingDown = true` inside `lifecycleService.onWillShutdown` before `storageService.close()` fires `onWillSaveState`, causing `ChatServiceImpl.saveState()` -> `storeSessions()` to return early and drop the final write on shutdown.
3. `vscode` commit `5286f5b9f6c` (removing the `Mobius Auto-Routing` / `Suggested Skills` card) was never pushed to `origin/main` of `Mobius-vscode`, so all `v1.0.38` GitHub Actions workflows failed at `Checkout required submodules` and users remained on `v1.0.37`. Additionally, `continueChatAgent.ts` still emitted `"Loading skills catalog…"` to the chat response stream on cold cache.

## Goal
1. Persist local and external chat sessions immediately when a request completes and reliably flush all live sessions during `onWillShutdown` without dropping writes.
2. Keep skill catalog warmup silent (log only, no chat markdown noise) alongside the already-removed `Mobius Auto-Routing` / `Suggested Skills` card.
3. Hotfix the locally installed Mobius (`%LOCALAPPDATA%\Programs\Mobius`) so the user can verify before pushing `Mobius-vscode` and triggering a new GitHub Actions release tag.

## Non-goals
- Do not push or trigger GitHub Actions until the user confirms the local hotfix works.
- Leave untracked `.continue/mcpServers/desktop-skydive.json` untouched.

## Tasks
1. [x] Update `vscode/src/vs/workbench/contrib/chat/common/model/chatSessionStore.ts` to support `registerShutdownFlush(...)` and flush/join all live sessions during `onWillShutdown` before marking `shuttingDown = true`.
2. [x] Update `vscode/src/vs/workbench/contrib/chat/common/chatService/chatServiceImpl.ts` to register shutdown flush and persist the completed session in `rawResponsePromise.finally(...)`.
3. [x] Update `vscode/src/vs/workbench/contrib/continue/browser/continueChatAgent.ts` to remove the `"Loading skills catalog…"` chat progress message so automatic skill warmup is silent.
4. [x] Add unit test coverage in `vscode/src/vs/workbench/contrib/chat/test/common/model/chatSessionStore.test.ts` for `onWillShutdown` flushing newly provided live sessions.
5. [x] Compile `vscode` and run focused unit tests (`chatSessionStore.test.ts`, `continueRequestTodos.test.ts`, `continueSelectionEvidence.test.ts`).
6. [x] Build production/minified bundles and hotfix `%LOCALAPPDATA%\Programs\Mobius` with backup and manifest, verifying zero `Mobius Auto-Routing` / `Loading skills catalog` strings in installed bundles.
7. [x] Commit `vscode` submodule and parent repo locally (without pushing or tagging yet).

## Acceptance criteria
- Completing a chat request immediately persists the session to `.jsonl` and updates the index.
- Shutting down the window flushes and awaits all live sessions via `onWillShutdown` joiner even if no `storeTask` was previously in flight.
- Neither `Mobius Auto-Routing` / `Suggested Skills` nor `Loading skills catalog…` appears in chat responses.
- Local `%LOCALAPPDATA%\Programs\Mobius` is hotfixed and verified; `git status` is clean (except pre-existing `.continue/mcpServers/desktop-skydive.json`).
