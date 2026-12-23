# Request todos and silent skills

## Root cause
Default model-led mode skips request todos and DeepSeek delegates before initialization. Routing and skill learning publish chat progress, and learning delays completion.

## Goal
Show current top-level Agent todos immediately and run automatic routing and learning silently.

## Non-goals
Preserve Ask, subagent isolation, explicit tool feedback and existing history. Leave .continue/mcpServers/desktop-skydive.json untouched.

## Tasks
1. [x] In vscode/src/vs/workbench/contrib/continue/browser/continueChatAgent.ts and continueDeepSeekHarness.ts initialize before preflight and support todo updates in both paths. Pass eligibility through continueAgentHarness.ts and test continueRequestTodos.ts.
2. [x] Remove routing UI and move learning and RSI to a silent background sequence in continueChatAgent.ts.
3. [x] Verify and commit vscode then its parent pointer and plan. Root npm run check passed. The npm run compile wrapper lacked Get-FileHash in Windows PowerShell. The same full build passed via pwsh -NoProfile -File scripts/compile-vscode.ps1. From vscode, node test/unit/node/index.js --run src/vs/workbench/contrib/continue/test/browser/continueRequestTodos.test.ts --run src/vs/workbench/contrib/continue/test/browser/continueSelectionEvidence.test.ts passed all 28 tests. No interactive IDE test.

## Acceptance criteria
Fresh agent requests publish an in-progress item before asynchronous routing. Canceled and nested requests do not overwrite it. Automatic routing and learning emit no cards or notifications. Verify compilation and focused tests.
