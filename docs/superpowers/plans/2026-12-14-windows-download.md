# Windows installer download routing

## Root cause
The raw bootstrap can fail before TLS setup. A single stalled PowerShell request abandons the patch chain.

## Goal
Use working routes for Windows users and verify third-party downloads.

## Non-goals
No IP location lookup, release changes or editor changes.

## Tasks
1. [x] Update main.js, docs/main.js and web/main.js bootstrap with TLS and the official website fallback.
2. [x] Stream downloads in scripts/install-win.ps1, switch stalled downloads to gh-proxy and verify digests.
3. [x] Run scripts/test-install-win.ps1 under Windows PowerShell and pwsh, and node --check on each website script.

## Acceptance criteria
A failed direct patch retries the same asset before a full install. A corrupt mirror payload never runs. Check-only mode does not install.

Windows PowerShell 5.1 and PowerShell 7.7 passed all 19 scenarios and mirror tests. A live gh-proxy download of the v1.0.33 to v1.0.34 patch matched the GitHub digest (34,875,229 bytes). No update was installed.
