# Mobius source access and missing tools

## Root cause

The Continue and DeepSeek chat loops share a tool registry but lack a source locator and a tool-authoring workflow. The pinned DeepSeek checkout contains Cordis plugins. The local DeepSeek loop does not boot Cordis.

## Goal

Expose Mobius source locations and let agents create reusable project-local command-line tools when existing tools cannot complete a request.

## Non-goals

Installing arbitrary Cordis plugins in the renderer, modifying the running IDE, or automatically executing generated code.

## Tasks

1. [x] Compare deepseek-harness/packages/todo/tool-todo/src/index.ts and packages/mcp/README.md with vscode/src/vs/workbench/contrib/continue/browser/continueDeepSeekHarness.ts.
2. [x] Add shared schemas, source checkout discovery and trusted workspace tool creation in the Continue browser contribution.
3. [x] Run the client type check and focused tests from vscode and verify both repositories.

## Usage and verification

Set `mobius.agentHarness.sourceRoot` in machine settings to a Mobius or Mobius-vscode checkout for cross-project access. The locator checks workspace folders and the development app root as fallbacks. An installed client without a checkout gets public source links. Generated tools are Node.js modules at `.mobius-tool-<name>.mjs` in the session working directory. Use `node ./.mobius-tool-<name>.mjs` via the existing terminal. Creation alone never runs code.

`npm --prefix vscode run typecheck-client` passed. A focused esbuild check compiled the changed modules and verified schema registration. A temporary dispatch test with mocked workbench services located this checkout, exercised the public fallback, rejected invalid names and untrusted writes, preserved a duplicate file, and ran a generated CLI with Node.

## Acceptance criteria

Both harnesses can locate an explicit or detected checkout, find the correct source repositories on installed clients, create a named helper without overwriting files, and use it via existing terminal tools.

## Implementation update

See [Model-led agent execution](2026-12-12-model-led-agent.md) for the implemented Cordis search bridge, tool discovery and optional terminal self-test. The investigation below describes the original baseline.

## Plugin investigation

The pinned todo plugin registers through `ctx.tools.register` and also needs session services. Mobius currently calls `loadAgentToolSuperset` and its own execution callback. Selecting DeepSeek changes the loop but does not load the plugin manager. The background Super Agent imports a separate prototype engine. The desktop build checks out that prototype independently of the full DeepSeek tree.

For plugins wrapping MCP servers, configure the underlying server directly in Mobius. DeepSeek's mcp-client consumes servers and does not export other Cordis plugins. For native tool plugins, a practical integration would run a pinned Cordis host out of process and expose selected tools through an MCP adapter, retaining per-session workspace, permission, cancellation and disposal handling. UI plugins and lifecycle hooks require separate integration. Test a single read-only plugin before enabling a broader catalog.
