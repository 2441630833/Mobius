# Facade Code Multi-Agent Integration (Stage 1 + Stage 2)

Mobius integrates [Facade Code](https://github.com/y5ez3g/facadecode) (MIT) as its high-performance multi-agent runtime, IDE Agent Panel, MCP Guest collaboration bus, and out-of-the-box `mobius-agent` custom CLI.

## Architecture

```mermaid
flowchart LR
  Chat[Mobius Chat / Continue / DeepSeek Harness] -->|stdio MCP Guest| Launcher[scripts/facade-mcp-launcher.js]
  Launcher -->|isolated FACADE_HOME| MCP[facade-mcp]
  Panel[Facade Agent Panel Extension] -->|Daemon JSON-RPC| Daemon[(facade daemon)]
  MCP --> Daemon
  Daemon -->|PTY tabs| MobiusCLI[mobius / mobius-planner / mobius-architect / mobius-reviewer / mobius-tester]
  Daemon -->|PTY tabs| ThirdParty[Claude Code / Codex / OpenCode / Copilot CLI / ...]
  MobiusCLI -->|reuses| Config[.env & ~/.continue/config.yaml + .agents/skills + ECC]
```

### Key Design Decisions

1. **Isolated Facade home**: Mobius defaults `FACADE_HOME` to `~/.mobius/facade` (unless the user explicitly sets `FACADE_HOME`) so Mobius never collides with a standalone `~/.facade` setup.
2. **Safe approval default**: `scripts/facade/ensure-config.mjs` initializes a new `facade.json` with `"yolo": false` (preserving user edits if the file already exists) and never stores API keys in `facade.json`.
3. **Out-of-the-box multi-agent with zero third-party CLI requirement**: Five custom CLIs are registered automatically using `scripts/mobius-agent/cli.mjs`:
   - `mobius` — general Mobius Agent reusing Mobius's `.env` / `~/.continue/config.yaml`, `.agents/skills/`, and ECC library.
   - `mobius-planner` — ECC `planner` specialist role.
   - `mobius-architect` — ECC `architect` specialist role.
   - `mobius-reviewer` — ECC `code-reviewer` specialist role.
   - `mobius-tester` — ECC `tdd-guide` specialist role.
4. **Pinned SHA-256 artifacts**: `config/facade.version` pins Facade Extension `0.1.7` (Facade Framework `0.1.1`) across all six platforms (`win32/darwin/linux` × `x64/arm64`) plus the universal `facade.facadecode-window` companion extension.
5. **Graceful MCP fallback**: `.mcp.json` and `.continue/mcpServers/facade.json` point to `scripts/facade-mcp-launcher.js`. If binaries are not installed yet, it serves `scripts/facade-mcp-fallback.js` (exposing all 8 Facade tool names with actionable setup instructions) instead of failing silently or blocking IDE startup with downloads.

## Quick Start

```powershell
# 1. Download SHA-256 verified Facade extensions & binaries, link dev extensions,
#    and provision ~/.mobius/facade/facade.json
npm run facade:setup

# 2. Verify MCP launcher (both fallback and live facade-mcp round-trip)
npm run facade:mcp-self-test

# 3. Verify mobius-agent diagnostics (no paid API call)
npm run mobius-agent:doctor

# 4. Run automated unit & integration tests
npm run facade:test

# 5. Start Mobius (auto-sets FACADE_HOME and syncs facade.json)
npm start

# Optional: hot-update an already-installed Windows Mobius client + staged tree
npm run patch:facade
```

## Using `mobius-agent` Directly

```powershell
# Interactive REPL (same entry Facade launches in Agent Panel tabs)
npm run mobius-agent

# Start with a specific ECC specialist role
npm run mobius-agent -- --role code-reviewer

# One-shot headless task
npm run mobius-agent -- -p "Summarize scripts/facade/resolve.mjs"

# Enable Facade MCP Guest tools inside mobius-agent to orchestrate sibling agents
npm run mobius-agent -- --facade-tools
```

Inside the interactive REPL, slash commands are available:
`/help`, `/status`, `/model`, `/role [name]`, `/roles`, `/skills [query]`, `/skill <name>`, `/facade [on|off|list]`, `/clear`, `/exit`.

## Packaging & Environment Variables

Packaged Windows (`scripts/package.ps1`), Linux (`scripts/package-linux.sh`), and macOS (`scripts/package-mac.sh`) builds automatically invoke `scripts/stage-facade.mjs` to bundle `facade.facadecode`, `facade.facadecode-window`, `scripts/facade-mcp-launcher.js`, `scripts/facade/`, `scripts/mobius-agent/`, and `LICENSE-FACADECODE.txt`.

| Variable | Effect |
|---|---|
| `FACADE_HOME` | Override Mobius's default `~/.mobius/facade` state directory (must be an absolute path) |
| `FACADE_BIN_DIR` | Override directory containing `facade` and `facade-mcp` binaries |
| `FACADE_VSIX_DIR` | Local folder containing pre-downloaded `.vsix` files for offline setup/packaging |
| `FACADE_VSIX_BASE_URL` | Custom mirror base URL for pinned `.vsix` downloads |
| `GH_PROXY` | Optional GitHub download proxy prefix |
| `SKIP_FACADE_STAGE=1` | Skip staging Facade payload during packaging |

## Platform Notes

- **Windows**: Facade Framework officially targets Windows 11 / Windows Server 2022 and later (ConPTY). The bundled Windows extension includes `conpty.dll` and `OpenConsole.exe`; on Windows 10 hosts (< build 22000), `scripts/facade/resolve.mjs` emits a compatibility warning in diagnostics.
- **Super Agent coexistence**: Facade complements — rather than replaces — Mobius's background [Super Agent](super-agent.md) (`dsh-superagent-prototype` scheduling, SQLite budgets, Git worktree isolation, and independent verification).
