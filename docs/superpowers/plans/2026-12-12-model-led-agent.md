# Model-led agent execution

## Root cause

Continue forces planning, research and edits based on prompt heuristics. DeepSeek cuts off at step 25 and serializes tool outputs as user prose.

## Goal

Give both models control over tool choice and task length as long as they make progress.

## Non-goals

Changing user permissions, cancellation, workspace trust or the web-search toggle.

## Tasks

1. [x] Add a default-on model-led setting and relax forced actions in continueChatAgent.ts.
2. [x] Improve DeepSeek history, tool results and step handling in continueDeepSeekHarness.ts.
3. [x] Run npm --prefix vscode run typecheck-client and exercise tool loops and settings.
4. [x] Stage a pinned Cordis MCP host and expose its read-only search tools in both harnesses. Test generated CLI discovery and invocation through normal terminal execution.

## Acceptance criteria

The model can answer directly, investigate before editing, do multi-source research and continue beyond 25 steps. Tool IDs and errors reach the provider. The guided workflow remains selectable.

## Runtime

Both Continue and DeepSeek agent turns offer `dsh_glob` and `dsh_grep` in trusted local workspaces. Desktop packaging stages the `scripts/mobius-dsh` extension. It opens a Cordis host over MCP for each request and closes it on cancellation or completion. The host exposes the native DeepSeek filesystem search plugin only. Other plugins may require additional services. If Node.js is unavailable on PATH or the host fails to start, the agent retains its built-in tools.

The published DeepSeek packages are pinned to 0.2.2-rc.5 because the matching rc.3 native executor for the checkout was unavailable. For development run `npm ci --prefix scripts/mobius-dsh --ignore-scripts` and launch the editor with `--extensionDevelopmentPath=<absolute path to scripts/mobius-dsh>`. Run `node --test scripts/mobius-dsh/bridge.test.cjs` to exercise the actual host.

The new settings default to true. Set `mobius.agentHarness.deepSeekSearch` to false to disable the search plugin or `mobius.agentHarness.modelLed` to false to restore guided execution. Model-led DeepSeek turns stop after eight consecutive identical calls with unchanged output or the 100,000-step emergency limit. Model context and provider limits still apply.

When a capability is missing, the prompt directs the model to discover project helpers with `list_workspace_tools`, inspect relevant code and generate a reusable CLI via `create_workspace_tool`. The model can supply `runSelfTest: true` to request a terminal invocation with `--self-test`. The flag is optional and creation alone does not execute code. The CLI is ordinary project code and its self-test is not sandboxed. Inspect existing tools before running them.

## Verification

- Full build via `pwsh -NoProfile -File scripts/compile-vscode.ps1` and client type check passed. Run `node --test scripts/mobius-dsh/harness.test.mjs` after compilation. A simulated provider completed 26 distinct DeepSeek calls and received correlated tool error results. Guided mode ended at 25 and identical unchanged calls stopped at eight.
- A generated CLI passed discovery, validation, trust, duplicate protection and self-test checks using a mocked workbench terminal service backed by Node.
- Windows x64 staging passed the extension test with real search results, workspace path validation and session teardown. The Linux and macOS packaging scripts passed Bash syntax checks.
