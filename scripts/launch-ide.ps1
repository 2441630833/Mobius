# Launch Mobius (VS Code fork)
$ErrorActionPreference = "Stop"
try { [Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false) } catch {}
try { $OutputEncoding = [System.Text.UTF8Encoding]::new($false) } catch {}
$env:PYTHONIOENCODING = "utf-8"
cmd /c chcp 65001 > $null 2>&1
$Root = Split-Path -Parent $PSScriptRoot
$CodeBat = Join-Path $Root "vscode\scripts\code.bat"
$ExtJs = Join-Path $Root "continue\extensions\vscode\out\extension.js"
$MainJs = Join-Path $Root "vscode\out\main.js"
$ElectronExe = Join-Path $Root "vscode\.build\electron\Mobius.exe"

if (-not (Test-Path $CodeBat)) {
    Write-Host "VS Code source not found. Expected directory: vscode/" -ForegroundColor Red
    exit 1
}

if (-not (Test-Path $ExtJs)) {
    Write-Host "Continue extension not built. Run: npm run install:continue" -ForegroundColor Yellow
    npm run install:continue
    if ($LASTEXITCODE -ne 0) { exit 1 }
}

if (-not (Test-Path $MainJs)) {
    Write-Host "VS Code is not compiled (missing vscode/out/main.js)." -ForegroundColor Red
    Write-Host "Run: npm run build:vscode" -ForegroundColor Yellow
    exit 1
}

# Model config is persisted in .env + ~/.continue/config.yaml after saving in Settings.
# Run `npm run sync:config` manually if you edit .env by hand.
& "$Root\scripts\sync-brand-assets.ps1"
& "$Root\scripts\ensure-electron.ps1"
if ($LASTEXITCODE) { exit $LASTEXITCODE }
& "$Root\scripts\ensure-native-modules.ps1"
if ($LASTEXITCODE) { exit $LASTEXITCODE }
& "$Root\scripts\ensure-minilm.ps1"
if ($LASTEXITCODE) { exit $LASTEXITCODE }

Write-Host "Launching Mobius..." -ForegroundColor Cyan
Push-Location (Join-Path $Root "vscode")
# NODE_OPTIONS is for Node build scripts only -- Electron rejects most NODE_OPTIONs at runtime.
Remove-Item Env:NODE_OPTIONS -ErrorAction SilentlyContinue
# Leftover from `ELECTRON_RUN_AS_NODE=1` (e.g. ad-hoc Electron-as-Node probes) breaks normal IDE launch.
Remove-Item Env:ELECTRON_RUN_AS_NODE -ErrorAction SilentlyContinue
$env:VSCODE_SKIP_NODE_VERSION_CHECK = "1"
# Do not auto-pop Git Credential Manager (gitee.com / github.com) from fetch or agent terminals.
$env:GIT_TERMINAL_PROMPT = "0"
$env:GCM_INTERACTIVE = "never"
# Isolate Mobius's Facade Framework state and register built-in mobius-agent CLIs (safe default yolo=false).
if (-not $env:FACADE_HOME) {
    $env:FACADE_HOME = Join-Path $HOME ".mobius\facade"
}
if (Test-Path (Join-Path $Root "scripts\facade\ensure-config.mjs")) {
    try { & node (Join-Path $Root "scripts\facade\ensure-config.mjs") --quiet } catch {}
}
# Agent tool superset needs GitHub.copilot-chat languageModelTools (read_file, replace_string_in_file, …).
# Keep skipping GitHub.copilot (inline completions) to avoid clashing with Continue autocomplete.
# Set MOBIUS_SKIP_COPILOT=1 to skip both and force Continue-only tool fallback.
# vscode.github-authentication is not compiled in source-run; Mobius does not use GitHub login.
if ($env:MOBIUS_SKIP_COPILOT -eq "1") {
    Write-Host "MOBIUS_SKIP_COPILOT=1 -- skipping GitHub.copilot-chat and GitHub.copilot" -ForegroundColor Yellow
    $env:VSCODE_SKIP_BUILTIN_EXTENSIONS = "GitHub.copilot-chat,GitHub.copilot,vscode.github-authentication"
} else {
    $env:VSCODE_SKIP_BUILTIN_EXTENSIONS = "GitHub.copilot,vscode.github-authentication"
}
# Avoid re-downloading Electron on every launch (rimraf fails if IDE is still running).
if (Test-Path $ElectronExe) {
    $env:VSCODE_SKIP_PRELAUNCH = "1"
}
$launchArgs = @("--agents", "--disable-workspace-trust")
if (-not ($args -match '^--locale')) {
    $launchArgs += "--locale=zh-cn"
}
$launchArgs += $args
& .\scripts\code.bat @launchArgs
$exitCode = $LASTEXITCODE
Remove-Item Env:VSCODE_SKIP_PRELAUNCH -ErrorAction SilentlyContinue
Pop-Location
exit $exitCode
