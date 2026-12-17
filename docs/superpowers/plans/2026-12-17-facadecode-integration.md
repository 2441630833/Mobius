# Facade Code Integration Plan (Stage 1 + Stage 2)

Date: 2026-12-17
Workspace: `e:\MobiusCode\Mobius`
Initial repo state: `git status --short` clean; all submodules clean (no leftover uncommitted work).

## Root Cause / Motivation

Mobius has strong single-agent intelligence (Continue + DeepSeek harness, `.agents/skills/` hybrid intent retrieval, 71 ECC specialist profiles, RSI loop) and a headless background Super Agent (`dsh-superagent-prototype` + `scripts/superagent/`). However, Mobius lacks:
1. A modern, interactive multi-agent IDE panel with live editor-tab PTYs (current Super Agent only exposes a static loopback `panel.html`).
2. High-performance agent-to-agent orchestration (`start_agent`, `send_message`, `read_messages`, `read_screen`, `type_text`, `press_keys`) and multi-machine SSH Agent Mesh.
3. Native management of external AI coding CLIs alongside an out-of-the-box Mobius CLI so users with only a Mobius API key can run multi-agent workflows immediately without installing third-party CLIs.

`y5ez3g/facadecode` (MIT license, Rust Facade Framework `0.1.1` + VS Code Facade Extension `0.1.7`, `engines.vscode: ^1.105.0`, compatible with Mobius's VS Code `1.126.0`, prebuilt 8-10 MB packages for all 6 target platforms) fits directly as Mobius's multi-agent runtime and panel layer.

## Goal

Deliver Stage 1 (MCP Guest integration + cross-platform extension/binary staging & packaging) and Stage 2 (`mobius-agent` custom CLI + safe `facade.json` provisioning + ECC/Skills integration):
- Isolate Mobius's Facade state under `~/.mobius/facade` by default (respecting explicit `FACADE_HOME`) with `yolo: false` as the safe initial default.
- Register `facade` MCP server in `.mcp.json` and `.continue/mcpServers/facade.json` via `scripts/facade-mcp-launcher.js` with zero-dependency diagnostic fallback (`scripts/facade-mcp-fallback.js`) and `--self-test`.
- Provide cross-platform setup (`scripts/setup-facade.mjs`) and client packaging staging (`scripts/stage-facade.mjs`) pinned with official SHA-256 checksums (`config/facade.version`) for `facade.facadecode` + `facade.facadecode-window`, wired into Windows, Linux, and macOS packaging and launch scripts without dirtying the `vscode/` submodule.
- Provide zero-dependency `scripts/mobius-agent/` custom CLI that auto-loads Mobius `.env` / `~/.continue/config.yaml` models, workspace `.agents/skills/`, ECC specialist profiles (`--role`), safe coding tools, loop hygiene guards, optional Facade MCP Guest bridge, and interactive PTY REPL / one-shot modes, automatically registered in `facade.json` as `mobius`, `mobius-planner`, `mobius-architect`, `mobius-reviewer`, and `mobius-tester`.

## Non-Goals

- Replacing Continue, DeepSeek harness, or `dsh-superagent-prototype` scheduling/SQLite/worktree verification gates (that belongs to Stage 3).
- Building Rust binaries from source during Mobius packaging (official MIT SHA-256 verified release VSIXs carry signed/prebuilt binaries for all 6 platforms).
- Modifying tracked files inside the `vscode/` or `continue/` git submodules.

## Tasks

- [x] 1. Pin Facade Code `0.1.7` / Framework `0.1.1` manifest (`config/facade.version`) with official SHA-256 checksums for all 6 targets plus `facadecode-window`.
- [x] 2. Implement shared Facade helpers (`scripts/facade/resolve.mjs`, `scripts/facade/ensure-config.mjs`, `scripts/facade/archive.mjs`), dev installer (`scripts/setup-facade.mjs`), and cross-platform packaging stager (`scripts/stage-facade.mjs`).
- [x] 3. Implement Facade MCP Guest launcher (`scripts/facade-mcp-launcher.js`) with diagnostic fallback (`scripts/facade-mcp-fallback.js`) and register in `.mcp.json` and `.continue/mcpServers/facade.json`.
- [x] 4. Implement `scripts/mobius-agent/` custom CLI (`config.mjs`, `skills.mjs`, `tools.mjs`, `facade-bridge.mjs`, `engine.mjs`, `cli.mjs`) reusing Mobius model config, `.agents/skills/`, and ECC specialist profiles.
- [x] 5. Wire npm scripts (`package.json`), packaging scripts (`scripts/package.ps1`, `scripts/package-linux.sh`, `scripts/package-mac.sh`), launch scripts (`scripts/launch-ide.ps1`, `scripts/launch-ide-linux.sh`, `scripts/launch-ide-mac.sh`), and documentation (`docs/facade-integration.md`, `README.md`, `README.zh-CN.md`).
- [x] 6. Write automated unit + integration test suite (`scripts/mobius-agent/mobius-agent.test.mjs`) and execute live verification: `npm run facade:setup`, `npm run facade:test`, `npm run facade:mcp-self-test`, isolated temp `FACADE_HOME` daemon + `mobius` agent smoke test, `stage-facade.mjs` staging verification, and PowerShell/Bash syntax checks.
- [x] 7. Verify clean `git status --short` (no submodule drift, no untracked throwaways), update plan checkboxes to 100%, and create a clean UTF-8 atomic commit.

## Acceptance Criteria

1. `npm run facade:setup` downloads and SHA-256-verifies `facadecode-win32-x64-0.1.7.vsix` and `facadecode-window-0.1.7.vsix`, extracts both extensions, links dev extensions cleanly without dirtying `git submodule status`, and provisions `~/.mobius/facade/facade.json` with `yolo: false` and all 5 `mobius*` entries.
2. `npm run facade:mcp-self-test` passes both fallback MCP round-trip and live `facade-mcp` round-trip in an isolated temp `FACADE_HOME` verifying all 8 Facade MCP tools.
3. `npm run facade:test` passes 100% of unit and mock-LLM integration tests for `config.mjs`, `skills.mjs`, `tools.mjs`, `engine.mjs`, `ensure-config.mjs`, and `facade-bridge.mjs`.
4. Live smoke test starts `mobius` custom CLI inside an isolated temporary `FACADE_HOME` via real `facade.exe`, verifies screen/status/stop, and leaves zero stray processes or files.
5. `scripts/stage-facade.mjs` dry-run into a temporary client directory passes layout + manifest + binary + license checks; PowerShell and Bash scripts pass syntax validation.
6. `git status --short` is clean after the final atomic commit.
