# Linux update failure + "Automatic routing: none" fix

## Root cause

1. **Linux update failed with `curl: (56) Failure when receiving data from the peer`.**
   `scripts/install-linux.sh` downloads the ~230 MB `.deb` with a single
   `curl -# -L -o` call: no retry, no resume, no stall detection, no mirror,
   no checksum. Any connection reset from GitHub's CDN (common on CN networks)
   aborts the update. It also kills the running Mobius *before* the download.
2. **Auto routing always shows `suggested skills: none; ECC agent profiles: none`.**
   - The Linux `.deb`/`.tar.gz` never stage ECC (`scripts/package-linux.sh`
     has no equivalent of `stage-ecc.ps1`). The ECC prompt-file provider then
     registers 0 skills / 0 agents, the preflight script is missing, so the
     skill catalog is empty on a normal Linux workspace -> always `none`.
   - When ECC preflight *does* succeed (Windows), the chat agent prints the
     routing line from the ECC result only (`formatEccPreflight`) and sets
     `eccCandidatesShown`, which suppresses the line built from the real
     Mobius `routedSkillNames`.
   - ECC `consult.js` tokenises with `[^a-z0-9]` -> Chinese prompts produce
     zero tokens -> ECC skills/agents are always empty for Chinese requests.
   - Preflight runs `node ...`; Linux desktops often have no system Node.

## Goal

- Linux updater survives connection drops (resume + retries + verified mirrors)
  and never leaves the user without a working install.
- Routing line reflects the actual routed skills (Mobius + ECC) and ECC agents,
  including for Chinese prompts and on Linux packages.

## Non-goals

- Changing the ECC submodule itself.
- Redesigning the embedding router.

## Tasks

- [x] 1. `install-linux.sh`: resumable download with retries, stall timeout,
      SHA-256 verification from the GitHub API `digest`, optional mirrors
      (only when a checksum is known), package integrity check, kill Mobius only
      after a verified download, `--download-only` for testing.
- [x] 2. `scripts/test-install-linux.sh`: local flaky Range HTTP server test that
      drops the connection mid-transfer; asserts resume + checksum pass, and
      checksum mismatch fails.
- [x] 3. `scripts/stage-ecc.mjs` (cross-platform) + call it from
      `package-linux.sh` and `package-mac.sh`.
- [x] 4. `ecc-agent-preflight.js`: expand CJK terms to English keywords before
      `buildConsultation`.
- [x] 5. ECC commands: on non-Windows fall back to the bundled Electron runtime
      (`ELECTRON_RUN_AS_NODE=1`) when `node` is missing.
- [x] 6. Chat agent: preflight shows only the stack; routing line is always
      printed after skill resolution using merged Mobius + ECC skills.
- [x] 7. Skills router: CJK -> English glossary expansion for lexical overlap.
- [x] 8. Unit tests for 4/6/7, compile, run tests, CI workflow that installs the
      latest release on ubuntu x64/arm64 and runs the smoke test.

## Acceptance criteria

- `bash scripts/test-install-linux.sh` passes.
- `node scripts/ecc-agent-preflight.js --json "帮我修复linux更新失败并测试所有功能"`
  returns non-empty `matchedSkills`.
- vscode TypeScript compile has no errors in touched files; continue unit tests pass.
