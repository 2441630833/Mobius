# Fix Windows incremental update encoding & missing main.js, harden macOS/Linux installers

## Root cause
1. `scripts/generate-delta.ps1` fetched remote release manifests via `Invoke-RestMethod` without forcing UTF-8 decoding. Because GitHub release `.json` assets return `application/octet-stream`, Windows PowerShell 5.1 decoded UTF-8 Chinese paths (`中国电信`, `中国电建`, `中汽研`) as ISO-8859-1 mojibake (`ä¸­å›½ç”µä¿¡`), causing 30 unchanged files to be falsely marked as `deleted` + `added` in every delta zip.
2. `scripts/install-win.ps1` and `scripts/apply-delta.ps1` read `patch-manifest.json` using `Get-Content $manifestPath -Raw` without `-Encoding UTF8`. On Chinese Windows (CP936/GBK), PowerShell 5.1 corrupted the UTF-8 paths in `patch-manifest.json`, causing incremental patch verification/application failures.
3. Neither `install-win.ps1` nor `apply-delta.ps1` verified core runtime files (`resources\app\out\main.js`, `workbench.desktop.main.js`, `sessions.desktop.main.js`, `package.json`, `product.json`) before or after patching, nor guarded against NTFS case-insensitive delete collisions or transient file locks. If `out\main.js` was missing, re-running `install-win.ps1` reported `[Up to Date]` and refused to repair.
4. `scripts/install-mac.sh` (`valid_app`) and `scripts/install-linux.sh` did not verify `resources/app/out/main.js` / `package.json` for self-healing or post-install integrity, and Linux `.tar.gz` extracted in-place without staging.

## Goal
1. Fix UTF-8 decoding in `scripts/generate-delta.ps1`, `scripts/install-win.ps1`, and `scripts/apply-delta.ps1`.
2. Add `Test-MobiusInstallationIntegrity` (checking `Mobius.exe`, `package.json`, `product.json`, `out/main.js`, `workbench.desktop.main.js`, `sessions.desktop.main.js`) to `install-win.ps1` and `apply-delta.ps1` for pre-patch, post-patch, post-full-install, and up-to-date self-healing checks, plus NTFS case-insensitive delete protection and locked-file copy retries.
3. Add `out/main.js` + `package.json` integrity checks to `scripts/install-mac.sh` (`valid_app`) and `scripts/install-linux.sh` (including atomic staging for `.tar.gz`).
4. Add unit/regression tests and verify all PowerShell/bash syntax and test suites pass.

## Non-goals
- Do not touch untracked `.continue/mcpServers/desktop-skydive.json`.
- Keep `scripts/install-win.ps1` pure ASCII without BOM.

## Tasks
1. [x] Fix UTF-8 manifest reading in `scripts/generate-delta.ps1` (both remote download and local files).
2. [x] Fix UTF-8 `patch-manifest.json` reading, add `Test-MobiusInstallationIntegrity`, NTFS case-collision delete guard, and copy-retry in `scripts/install-win.ps1` and `scripts/apply-delta.ps1`.
3. [x] Harden `scripts/install-mac.sh` (`valid_app`) and `scripts/install-linux.sh` (install integrity + `.tar.gz` atomic staging + post-install verification).
4. [x] Run `scripts/test-install-win.ps1`, `scripts/test-delta-update.ps1`, PowerShell syntax checks, and bash syntax checks (`bash -n` if available).
5. [x] Commit and push to `origin/main` (so `irm https://raw.githubusercontent.com/.../scripts/install-win.ps1` immediately serves the fixed installer to affected users!).

## Acceptance criteria
- `generate-delta.ps1` decodes remote and local UTF-8 manifests without mojibake.
- `install-win.ps1` and `apply-delta.ps1` read UTF-8 `patch-manifest.json` cleanly on CP936 Windows, refuse to skip repair when `resources\app\out\main.js` is missing, and fall back to full installer when an installation is incomplete or post-patch verification fails.
- `install-win.ps1` remains pure ASCII without BOM.
- `install-mac.sh` and `install-linux.sh` verify `out/main.js` and `package.json`.
- All installer & delta tests pass with 0 failures.
