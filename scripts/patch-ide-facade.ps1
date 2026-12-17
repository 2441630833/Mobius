#Requires -Version 5.1
<#
.SYNOPSIS
    Hot-update (patch) Facade Code extensions, binaries, MCP launcher, and
    mobius-agent CLI into existing local / staged Windows Mobius installations.

.DESCRIPTION
    Mirrors scripts/patch-ide-godot.ps1 and .mobius-*-hotfix.json conventions:
      1. Runs `node scripts/stage-facade.mjs` against `VSCode-win32-<Arch>` (if present)
         and `%LOCALAPPDATA%\Programs\Mobius` (or `-InstallDir`). Reuses cached
         SHA-256 verified VSIXs from `tools/facade/cache/`.
      2. Writes `.mobius-facade-hotfix.json` in each patched tree.
      3. Clears `%APPDATA%\Mobius\CachedProfilesData\**\extensions.builtin.cache`
         so `Mobius.exe` immediately discovers `facade.facadecode` and
         `facade.facadecode-window` on next start.
      4. Non-destructively ensures `facade.home` in `%APPDATA%\Mobius\User\settings.json`
         and global `facade` MCP registration in `%APPDATA%\Mobius\User\mcp.json`
         plus `%USERPROFILE%\.continue\mcpServers\facade.json` (when not already set).
      5. Syncs `%USERPROFILE%\.mobius\facade\facade.json` via `ensure-config.mjs`.
      6. Restarts Mobius only when it was running before patching or `-Restart` is set.
#>
[CmdletBinding()]
param(
    [string]$InstallDir = '',
    [ValidateSet('x64', 'arm64')]
    [string]$Arch = 'x64',
    [switch]$SkipStaged,
    [switch]$SkipUserConfig,
    [switch]$Restart,
    [switch]$NoRelaunch
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
try { [Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false) } catch {}
try { $OutputEncoding = [System.Text.UTF8Encoding]::new($false) } catch {}

$Root = Split-Path -Parent $PSScriptRoot
$StageScript = Join-Path $Root 'scripts\stage-facade.mjs'
$ManifestPath = Join-Path $Root 'config\facade.version'

if (-not (Test-Path -LiteralPath $StageScript -PathType Leaf)) {
    throw "Missing staging script: $StageScript"
}
if (-not (Test-Path -LiteralPath $ManifestPath -PathType Leaf)) {
    throw "Missing Facade manifest: $ManifestPath"
}

$manifest = Get-Content -LiteralPath $ManifestPath -Raw -Encoding UTF8 | ConvertFrom-Json
$sourceCommit = ''
try {
    $sourceCommit = (git -C $Root rev-parse HEAD 2>$null | Out-String).Trim()
} catch {}

if (-not $InstallDir) {
    $InstallDir = Join-Path $env:LOCALAPPDATA 'Programs\Mobius'
}

$wasRunning = @(Get-Process -Name 'Mobius' -ErrorAction SilentlyContinue).Count -gt 0
if ($wasRunning) {
    Write-Host '[INFO] Stopping running Mobius process(es) before patching...' -ForegroundColor Yellow
    & (Join-Path $Root 'scripts\restart-mobius.ps1') -NoRelaunch
    if ($LASTEXITCODE -ne 0) { throw 'Failed to stop running Mobius instance(s)' }
}

$targets = New-Object System.Collections.Generic.List[string]
if (-not $SkipStaged) {
    $stagedDir = Join-Path $Root "VSCode-win32-$Arch"
    if (Test-Path -LiteralPath (Join-Path $stagedDir 'resources\app\package.json') -PathType Leaf) {
        $targets.Add((Resolve-Path -LiteralPath $stagedDir).Path)
    }
}
if (Test-Path -LiteralPath (Join-Path $InstallDir 'resources\app\package.json') -PathType Leaf) {
    $resolvedInstall = (Resolve-Path -LiteralPath $InstallDir).Path
    if (-not $targets.Contains($resolvedInstall)) {
        $targets.Add($resolvedInstall)
    }
}

if ($targets.Count -eq 0) {
    Write-Host "[WARN] No Mobius installation or staged tree found to patch (checked $InstallDir)." -ForegroundColor Yellow
    exit 0
}

$utf8NoBom = [System.Text.UTF8Encoding]::new($false)
$patched = 0

foreach ($client in $targets) {
    Write-Host "`n== Patching Facade payload -> $client" -ForegroundColor Cyan
    & node $StageScript $client $Arch win32
    if ($LASTEXITCODE -ne 0) {
        throw "stage-facade.mjs failed for $client"
    }

    $tagFile = Join-Path $client '.mobius-installed-tag'
    $releaseTag = $null
    if (Test-Path -LiteralPath $tagFile -PathType Leaf) {
        try { $releaseTag = (Get-Content -LiteralPath $tagFile -Raw -Encoding UTF8).Trim() } catch {}
    }

    $marker = [ordered]@{
        name                = 'facade'
        appliedAt           = (Get-Date).ToUniversalTime().ToString('o')
        sourceCommit        = $sourceCommit
        extensionVersion    = $manifest.extensionVersion
        frameworkVersion    = $manifest.frameworkVersion
        arch                = $Arch
        releaseTagUnchanged = $releaseTag
        extensions          = @('facade.facadecode', 'facade.facadecode-window')
    }
    $markerPath = Join-Path $client '.mobius-facade-hotfix.json'
    [System.IO.File]::WriteAllText($markerPath, (($marker | ConvertTo-Json -Depth 4) + "`n"), $utf8NoBom)
    Write-Host "[ OK ] Wrote hotfix marker: $markerPath" -ForegroundColor Green
    $patched++
}

# Invalidate cached built-in extension scans so Mobius.exe discovers the new built-in extensions immediately.
$cacheRoot = Join-Path $env:APPDATA 'Mobius\CachedProfilesData'
if (Test-Path -LiteralPath $cacheRoot -PathType Container) {
    $caches = @(Get-ChildItem -LiteralPath $cacheRoot -Recurse -Filter 'extensions.builtin.cache' -File -ErrorAction SilentlyContinue)
    foreach ($cache in $caches) {
        Remove-Item -LiteralPath $cache.FullName -Force -ErrorAction SilentlyContinue
        Write-Host "[ OK ] Cleared built-in extension cache: $($cache.FullName)" -ForegroundColor Green
    }
}

# Resolve preferred installed Mobius root for global user MCP / settings defaults.
$liveInstall = if (Test-Path -LiteralPath (Join-Path $InstallDir 'scripts\facade-mcp-launcher.js') -PathType Leaf) {
    (Resolve-Path -LiteralPath $InstallDir).Path
} else {
    $targets[$targets.Count - 1]
}
$facadeHome = if ($env:FACADE_HOME) { $env:FACADE_HOME } else { Join-Path $HOME '.mobius\facade' }

if (-not $SkipUserConfig) {
    $syncNodeScript = @'
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const [liveInstall, facadeHome, appData, userHome, root] = process.argv.slice(2);
const { stripJsonCommentsAndTrailingCommas } = await import(
	pathToFileURL(path.join(root, 'scripts', 'facade', 'ensure-config.mjs')).href
);

function readJsonSafe(filePath) {
	if (!fs.existsSync(filePath)) return { exists: false, data: {} };
	const raw = fs.readFileSync(filePath, 'utf8');
	return { exists: true, data: JSON.parse(stripJsonCommentsAndTrailingCommas(raw)) };
}

function writeJsonAtomic(filePath, data) {
	fs.mkdirSync(path.dirname(filePath), { recursive: true });
	const body = JSON.stringify(data, null, 4) + '\n';
	const tmp = `${filePath}.${process.pid}.tmp`;
	fs.writeFileSync(tmp, body, 'utf8');
	fs.renameSync(tmp, filePath);
}

const launcherPath = path.join(liveInstall, 'scripts', 'facade-mcp-launcher.js');

// 1. %APPDATA%\Mobius\User\settings.json -> facade.home (only when unset)
const settingsPath = path.join(appData, 'Mobius', 'User', 'settings.json');
try {
	const { data } = readJsonSafe(settingsPath);
	if (data && typeof data === 'object' && !Array.isArray(data) && !data['facade.home']) {
		data['facade.home'] = facadeHome;
		writeJsonAtomic(settingsPath, data);
		console.log(`[ OK ] Set facade.home in ${settingsPath} -> ${facadeHome}`);
	} else {
		console.log(`[SKIP] facade.home already set in ${settingsPath}`);
	}
} catch (err) {
	console.log(`[WARN] Skipped ${settingsPath} (${err.message})`);
}

// 2. %APPDATA%\Mobius\User\mcp.json -> servers.facade (for any workspace opened in Mobius.exe)
const mcpPath = path.join(appData, 'Mobius', 'User', 'mcp.json');
try {
	const { data } = readJsonSafe(mcpPath);
	if (data && typeof data === 'object' && !Array.isArray(data)) {
		if (!data.servers || typeof data.servers !== 'object' || Array.isArray(data.servers)) {
			data.servers = {};
		}
		const prev = data.servers.facade;
		const prevArg = Array.isArray(prev?.args) ? prev.args[0] : null;
		if (!prev || (typeof prevArg === 'string' && prevArg.endsWith('facade-mcp-launcher.js') && !fs.existsSync(prevArg))) {
			data.servers.facade = {
				type: 'stdio',
				command: 'node',
				args: [launcherPath],
				env: { NO_COLOR: '1' },
			};
			writeJsonAtomic(mcpPath, data);
			console.log(`[ OK ] Registered global Facade MCP server in ${mcpPath}`);
		} else {
			console.log(`[SKIP] Global Facade MCP server already configured in ${mcpPath}`);
		}
	}
} catch (err) {
	console.log(`[WARN] Skipped ${mcpPath} (${err.message})`);
}

// 3. ~/.continue/mcpServers/facade.json (for Continue in any workspace)
const contMcpPath = path.join(userHome, '.continue', 'mcpServers', 'facade.json');
try {
	const { exists, data } = readJsonSafe(contMcpPath);
	const prevArg = data?.mcpServers?.facade?.args?.[0];
	if (!exists || (typeof prevArg === 'string' && prevArg.endsWith('facade-mcp-launcher.js') && !fs.existsSync(prevArg))) {
		const next = (data && typeof data === 'object' && !Array.isArray(data)) ? data : {};
		if (!next.mcpServers || typeof next.mcpServers !== 'object') next.mcpServers = {};
		next.mcpServers.facade = {
			command: 'node',
			args: [launcherPath],
			env: { NO_COLOR: '1' },
		};
		writeJsonAtomic(contMcpPath, next);
		console.log(`[ OK ] Registered Continue global Facade MCP server in ${contMcpPath}`);
	} else {
		console.log(`[SKIP] Continue global Facade MCP server already exists: ${contMcpPath}`);
	}
} catch (err) {
	console.log(`[WARN] Skipped ${contMcpPath} (${err.message})`);
}
'@
    $tmpSync = Join-Path $env:TEMP ("mobius-facade-sync-{0}.mjs" -f $PID)
    [System.IO.File]::WriteAllText($tmpSync, $syncNodeScript, $utf8NoBom)
    try {
        & node $tmpSync $liveInstall $facadeHome $env:APPDATA $HOME $Root
        if ($LASTEXITCODE -ne 0) { throw 'Failed to sync user Facade settings' }
    } finally {
        Remove-Item -LiteralPath $tmpSync -Force -ErrorAction SilentlyContinue
    }
}

# Sync facade.json (safe default yolo=false + mobius* CLIs).
$ensureScript = Join-Path $liveInstall 'scripts\facade\ensure-config.mjs'
$env:FACADE_HOME = $facadeHome
& node $ensureScript --home $facadeHome | Out-Host
if ($LASTEXITCODE -ne 0) { throw 'ensure-config.mjs failed' }

Write-Host "`n[ OK ] Hot-updated $patched Mobius tree(s) with Facade Code $($manifest.extensionVersion)." -ForegroundColor Green

if (($wasRunning -or $Restart) -and -not $NoRelaunch) {
    & (Join-Path $Root 'scripts\restart-mobius.ps1')
    exit $LASTEXITCODE
}

exit 0
