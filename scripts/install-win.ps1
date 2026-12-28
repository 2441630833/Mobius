# =============================================================================
# Mobius IDE - Windows One-Line Fast Installer & Auto-Updater
# Keep this file ASCII without a BOM for both irm | iex and saved PS 5.1 scripts.
# Usage:
#   [Net.ServicePointManager]::SecurityProtocol=[Net.SecurityProtocolType]::Tls12; try{$m=irm https://raw.githubusercontent.com/2441630833/Mobius/main/scripts/install-win.ps1 -TimeoutSec 10 -ErrorAction Stop}catch{$m=irm https://mobiusai.si/install-win.ps1 -TimeoutSec 20 -ErrorAction Stop}; iex $m
#
# Flags / Options:
#   $env:MOBIUS_FORCE = "1"     # Force re-download and reinstall even if already latest
#   $env:MOBIUS_CHECK = "1"     # Check version only without downloading
#   $env:MOBIUS_AUTO_CLOSE = "0" # Keep this terminal open after success
#   .\install-win.ps1 -KeepOpen # Same override when running a saved script
# =============================================================================

[CmdletBinding()]
param(
    [switch]$Force = $false,
    [switch]$CheckOnly = $false,
    [switch]$KeepOpen = $false
)

$ErrorActionPreference = "Stop"
$Repo = "2441630833/Mobius"

function Show-MobiusToast {
    param([string]$Title, [string]$Message, [string]$InstallPath)

    try {
        # Inno Setup registers this ID on the Mobius Start Menu shortcut.
        $appId = 'Mobius'
        $productFile = Join-Path $InstallPath 'resources\app\product.json'
        if (Test-Path -LiteralPath $productFile) {
            $product = Get-Content -LiteralPath $productFile -Raw | ConvertFrom-Json
            if ($product.win32AppUserModelId) { $appId = $product.win32AppUserModelId }
        }
        $titleXml = [System.Security.SecurityElement]::Escape($Title)
        $messageXml = [System.Security.SecurityElement]::Escape($Message)
        $xml = '<toast><visual><binding template="ToastGeneric"><text>' + $titleXml +
            '</text><text>' + $messageXml + '</text></binding></visual></toast>'
        $xmlBase64 = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($xml))

        # Windows PowerShell provides WinRT on both PS 5.1 and PS 7 hosts,
        # without installing a notification module or leaving a helper window.
        $toastScript = @'
$ErrorActionPreference = 'Stop'
try {
    $null = [Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime]
    $null = [Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom.XmlDocument, ContentType = WindowsRuntime]
    $document = New-Object Windows.Data.Xml.Dom.XmlDocument
    $document.LoadXml([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('__XML__')))
    $notifier = [Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier('__APPID__')
    if ($notifier.Setting -ne 'Enabled') { throw 'Windows notifications are disabled.' }
    $toast = [Windows.UI.Notifications.ToastNotification]::new($document)
    $notifier.Show($toast)
} catch {
    exit 1
}
'@
        $toastScript = $toastScript.Replace('__XML__', $xmlBase64).Replace('__APPID__', $appId.Replace("'", "''"))
        $encoded = [Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($toastScript))
        $windowsPowerShell = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
        $notificationProcess = Start-Process -FilePath $windowsPowerShell -WindowStyle Hidden -PassThru `
            -ArgumentList "-NoProfile -NonInteractive -EncodedCommand $encoded"
        try {
            # Cache the handle so Windows PowerShell 5.1 retains the exit code.
            $null = $notificationProcess.Handle
            if (-not $notificationProcess.WaitForExit(10000)) {
                $notificationProcess.Kill()
                throw 'Windows notification timed out.'
            }
            if ($notificationProcess.ExitCode -ne 0) { throw 'Windows could not show the notification.' }
        } finally {
            $notificationProcess.Dispose()
        }
        return $true
    } catch {
        Write-Warning "Mobius completed, but Windows notification failed. Keeping terminal open. $($_.Exception.Message)"
        return $false
    }
}

function Complete-MobiusInstall {
    param([string]$Title, [string]$Message, [string]$InstallPath)

    $notified = Show-MobiusToast -Title $Title -Message $Message -InstallPath $InstallPath
    $global:LASTEXITCODE = 0
    if ($notified -and -not $KeepOpen -and $env:MOBIUS_AUTO_CLOSE -ne '0') {
        Write-Host 'Success. Closing terminal in 2 seconds. Set MOBIUS_AUTO_CLOSE=0 to keep it open.' -ForegroundColor Cyan
        Start-Sleep -Seconds 2
        exit 0
    }
}


function Get-FastFileSha256 {
    param([string]$FilePath)
    $hasher = [System.Security.Cryptography.SHA256]::Create()
    $stream = $null
    try {
        $stream = [System.IO.File]::Open($FilePath, [System.IO.FileMode]::Open, [System.IO.FileAccess]::Read, [System.IO.FileShare]::Read)
        $hashBytes = $hasher.ComputeHash($stream)
        return ([System.BitConverter]::ToString($hashBytes) -replace '-', '').ToLowerInvariant()
    } finally {
        if ($stream) { $stream.Dispose() }
        $hasher.Dispose()
    }
}

function Get-MobiusTempAssetPath {
    param([string]$Prefix, [string]$Extension, $Asset)
    $digest = if ($Asset -and $Asset.digest) { [string]$Asset.digest } else { '' }
    if ($digest -match '^sha256:([a-f0-9]{64})$') {
        $shortHash = $Matches[1].Substring(0, 12)
        return (Join-Path $env:TEMP ("{0}-{1}{2}" -f $Prefix, $shortHash, $Extension))
    }
    return (Join-Path $env:TEMP ("{0}-{1}{2}" -f $Prefix, [guid]::NewGuid(), $Extension))
}

function Select-MobiusFastestRoutes {
    param(
        [string]$Url,
        [string[]]$Candidates,
        [int]$TimeoutMs = 3000
    )
    if (-not $Candidates -or $Candidates.Count -le 1) {
        return $Candidates
    }
    $probes = @()
    $sw = [System.Diagnostics.Stopwatch]::StartNew()
    foreach ($prefix in $Candidates) {
        $probeUri = $prefix + $Url
        $entry = [pscustomobject]@{
            Prefix   = $prefix
            Host     = ([uri]$probeUri).Host
            Req      = $null
            Async    = $null
            Done     = $false
            Ok       = $false
            Ms       = [int]::MaxValue
        }
        try {
            $req = [System.Net.HttpWebRequest]::Create($probeUri)
            $req.Method = 'HEAD'
            $req.AllowAutoRedirect = $false
            $req.UserAgent = 'Mobius-Installer-Windows'
            $req.Timeout = $TimeoutMs
            $entry.Req = $req
            $entry.Async = $req.BeginGetResponse($null, $null)
        } catch {
            $entry.Done = $true
        }
        $probes += $entry
    }

    try {
        while ($sw.ElapsedMilliseconds -lt $TimeoutMs) {
            $allDone = $true
            foreach ($p in $probes) {
                if (-not $p.Done) {
                    if ($p.Async -and $p.Async.IsCompleted) {
                        $p.Done = $true
                        try {
                            $resp = [System.Net.HttpWebResponse]$p.Req.EndGetResponse($p.Async)
                            $status = [int]$resp.StatusCode
                            $resp.Close()
                            if ($status -ge 200 -and $status -lt 400) {
                                $p.Ok = $true
                                $p.Ms = [int]$sw.ElapsedMilliseconds
                            }
                        } catch [System.Net.WebException] {
                            if ($_.Response) {
                                $status = [int]([System.Net.HttpWebResponse]$_.Response).StatusCode
                                $_.Response.Close()
                                if ($status -ge 200 -and $status -lt 400) {
                                    $p.Ok = $true
                                    $p.Ms = [int]$sw.ElapsedMilliseconds
                                }
                            }
                        } catch {}
                    } else {
                        $allDone = $false
                    }
                }
            }
            if ($allDone) { break }
            Start-Sleep -Milliseconds 40
        }
    } finally {
        foreach ($p in $probes) {
            if (-not $p.Done -and $p.Req) {
                try { $p.Req.Abort() } catch {}
            }
        }
    }

    $fast = @($probes | Where-Object { $_.Ok } | Sort-Object -Property Ms)
    $rest = @($probes | Where-Object { -not $_.Ok })
    if ($fast.Count -gt 0) {
        $summary = ($fast | ForEach-Object { "$($_.Host) ($($_.Ms)ms)" }) -join ', '
        Write-Host "Route probe: $summary" -ForegroundColor DarkGray
    }
    return @($fast + $rest | ForEach-Object { $_.Prefix })
}

function Receive-MobiusFile {
    param(
        [string]$Uri,
        [string]$OutFile,
        [long]$ExpectedSize = 0,
        [bool]$AllowResume = $true,
        [int]$SpeedLimit = 1024,
        [int]$SpeedTime = 60,
        [int]$MaxStallAttempts = 3,
        [int]$ConnectTimeout = 15
    )
    $curl = Join-Path $env:SystemRoot 'System32\curl.exe'
    if (Test-Path -LiteralPath $curl) {
        $maxTotalAttempts = 12
        $attempt = 0
        $stallAttempts = 0
        $useRevokeBestEffort = $false
        $didResetForRange = $false

        while ($true) {
            $attempt++
            $beforeBytes = if (Test-Path -LiteralPath $OutFile) { (Get-Item -LiteralPath $OutFile).Length } else { 0 }
            if ($ExpectedSize -gt 0 -and $beforeBytes -gt $ExpectedSize) {
                Remove-Item -LiteralPath $OutFile -Force -ErrorAction SilentlyContinue
                $beforeBytes = 0
            }
            if ($ExpectedSize -gt 0 -and $beforeBytes -eq $ExpectedSize) {
                return
            }
            if (-not $AllowResume -and $beforeBytes -gt 0) {
                Remove-Item -LiteralPath $OutFile -Force -ErrorAction SilentlyContinue
                $beforeBytes = 0
            }

            $curlArgs = @(
                '-q', '--fail', '--location', '--proto', '=https',
                '--connect-timeout', [string]$ConnectTimeout,
                '--speed-limit', [string]$SpeedLimit, '--speed-time', [string]$SpeedTime,
                '--progress-bar', '--output', $OutFile
            )
            if ($useRevokeBestEffort) {
                $curlArgs += '--ssl-revoke-best-effort'
            }
            if ($AllowResume -and $beforeBytes -gt 0) {
                $curlArgs += @('--continue-at', '-')
                Write-Host "Resuming download from $([math]::Round($beforeBytes / 1MB, 2)) MB..." -ForegroundColor DarkGray
            }
            $curlArgs += $Uri

            & $curl @curlArgs
            $code = $LASTEXITCODE
            if ($code -eq 0) { return }

            # Schannel revocation-offline (CRYPT_E_REVOCATION_OFFLINE / 0x80092013) -> retry once with best-effort revocation check
            if ($code -eq 35 -and -not $useRevokeBestEffort) {
                $useRevokeBestEffort = $true
                Write-Host "TLS revocation check failed; retrying with --ssl-revoke-best-effort..." -ForegroundColor DarkGray
                continue
            }

            # Server rejected byte range resume (exit 33) or HTTP 416 reported as exit 22 with --fail -> restart fresh once
            if (($code -eq 33 -or ($code -eq 22 -and $beforeBytes -gt 0)) -and -not $didResetForRange) {
                $didResetForRange = $true
                Remove-Item -LiteralPath $OutFile -Force -ErrorAction SilentlyContinue
                Write-Host "Server did not accept resume range; restarting download from 0%..." -ForegroundColor DarkGray
                continue
            }

            $afterBytes = if (Test-Path -LiteralPath $OutFile) { (Get-Item -LiteralPath $OutFile).Length } else { 0 }
            $retryableCodes = @(6, 7, 18, 28, 52, 55, 56)
            if ($retryableCodes -notcontains $code) {
                throw "curl failed ($code)"
            }

            if ($afterBytes -gt $beforeBytes) {
                $stallAttempts = 0
                Write-Host "Connection interrupted at $([math]::Round($afterBytes / 1MB, 2)) MB (curl $code); resuming..." -ForegroundColor DarkGray
            } else {
                $stallAttempts++
            }

            if ($attempt -ge $maxTotalAttempts -or $stallAttempts -ge $MaxStallAttempts) {
                throw "curl failed ($code)"
            }
            Start-Sleep -Seconds 2
        }
    } else {
        $ProgressPreference = 'SilentlyContinue'
        Invoke-WebRequest -Uri $Uri -OutFile $OutFile -UseBasicParsing -TimeoutSec 120
    }
}

function Save-MobiusAsset {
    param([string]$Url, [string]$Destination, $Asset, [ref]$Preferred)
    $digest = [string]$Asset.digest
    $verified = $digest -match '^sha256:[a-f0-9]{64}$'
    $expectedSize = if ($Asset -and $Asset.size) { [long]$Asset.size } else { 0 }
    $routes = @('')
    if ($verified -and $Url.StartsWith("https://github.com/$Repo/releases/download/")) {
        $candidates = @('', 'https://ghfast.top/', 'https://gh-proxy.com/', 'https://gh-proxy.org/')
        if ($Preferred.Value -and ($candidates -contains $Preferred.Value)) {
            $routes = @($Preferred.Value) + @($candidates | Where-Object { $_ -ne $Preferred.Value })
        } elseif (Get-Command Select-MobiusFastestRoutes -ErrorAction SilentlyContinue) {
            $routes = @(Select-MobiusFastestRoutes -Url $Url -Candidates $candidates -TimeoutMs 3000)
        } else {
            $routes = $candidates
        }
    }
    $sawIntegrityError = $false
    for ($idx = 0; $idx -lt $routes.Count; $idx++) {
        $prefix = $routes[$idx]
        $hasFallback = ($idx -lt ($routes.Count - 1))
        $uri = $prefix + $Url
        Write-Host "Downloading via $(([uri]$uri).Host)..." -ForegroundColor DarkGray
        try {
            if ($verified) {
                if ($hasFallback) {
                    # Switch to next mirror quickly if speed stays below 64 KB/s for 15s; partial bytes are resumed.
                    Receive-MobiusFile -Uri $uri -OutFile $Destination -ExpectedSize $expectedSize -AllowResume $true -SpeedLimit 65536 -SpeedTime 15 -MaxStallAttempts 1 -ConnectTimeout 10
                } else {
                    Receive-MobiusFile -Uri $uri -OutFile $Destination -ExpectedSize $expectedSize -AllowResume $true -SpeedLimit 1024 -SpeedTime 60 -MaxStallAttempts 3 -ConnectTimeout 15
                }
            } else {
                Receive-MobiusFile -Uri $uri -OutFile $Destination -ExpectedSize $expectedSize -AllowResume $false
            }
            if ($verified) {
                if ($expectedSize -gt 0 -and (Get-Item -LiteralPath $Destination).Length -ne $expectedSize) {
                    $sawIntegrityError = $true
                    Remove-Item -LiteralPath $Destination -Force -ErrorAction SilentlyContinue
                    throw 'Incomplete release asset'
                }
                if ((Get-FastFileSha256 $Destination) -ne $digest.Substring(7)) {
                    $sawIntegrityError = $true
                    Remove-Item -LiteralPath $Destination -Force -ErrorAction SilentlyContinue
                    throw 'Release SHA-256 mismatch'
                }
            }
            $Preferred.Value = $prefix
            return
        } catch {
            if (-not $verified) {
                Remove-Item -LiteralPath $Destination -Force -ErrorAction SilentlyContinue
            }
            Write-Warning "$(([uri]$uri).Host) failed: $($_.Exception.Message)"
        }
    }
    if ($sawIntegrityError) {
        Remove-Item -LiteralPath $Destination -Force -ErrorAction SilentlyContinue
    }
    throw "All eligible download routes failed for $Url"
}

function Parse-MobiusVersion {
    param([string]$Tag)
    if (-not $Tag) { return $null }
    $s = $Tag.Trim()
    if ($s -match '^v?(\d+(\.\d+)*)') {
        $digits = $Matches[1].Split('.')
        $major = if ($digits.Count -gt 0) { [int]$digits[0] } else { 0 }
        $minor = if ($digits.Count -gt 1) { [int]$digits[1] } else { 0 }
        $build = if ($digits.Count -gt 2) { [int]$digits[2] } else { 0 }
        $revision = if ($digits.Count -gt 3) { [int]$digits[3] } else { 0 }
        return [version]::new($major, $minor, $build, $revision)
    }
    return $null
}

function Compare-MobiusVersion {
    param([string]$VerA, [string]$VerB)
    $va = Parse-MobiusVersion $VerA
    $vb = Parse-MobiusVersion $VerB
    if ($va -and $vb) {
        return $va.CompareTo($vb)
    }
    return [string]::Compare($VerA, $VerB, [System.StringComparison]::OrdinalIgnoreCase)
}

function Resolve-MobiusLatestTagFromRedirect {
    param([string]$Repo)
    $latestUrl = "https://github.com/$Repo/releases/latest"
    $redirectUrl = $null
    foreach ($method in @('HEAD', 'GET')) {
        try {
            $req = [System.Net.HttpWebRequest]::Create($latestUrl)
            $req.Method = $method
            $req.AllowAutoRedirect = $false
            $req.UserAgent = "Mobius-Installer-Windows"
            $req.Timeout = 10000
            $resp = $req.GetResponse()
            $redirectUrl = $resp.Headers["Location"]
            $resp.Close()
            if ($redirectUrl) { break }
        } catch [System.Net.WebException] {
            if ($_.Response -and $_.Response.Headers["Location"]) {
                $redirectUrl = $_.Response.Headers["Location"]
                $_.Response.Close()
                break
            }
        } catch {}
    }
    if ($redirectUrl -and ($redirectUrl -match '/tag/([^/?#]+)')) {
        return $Matches[1].Trim()
    }
    return $null
}

function Find-MobiusPatchChain {
    param(
        [array]$Releases,
        [string]$FromTag,
        [string]$ToTag,
        [string]$Arch = 'x64'
    )

    if (-not $Releases -or -not $FromTag -or -not $ToTag -or ($FromTag -eq $ToTag)) {
        return $null
    }

    $cleanTag = {
        param([string]$t)
        if (-not $t) { return '' }
        $s = $t.Trim()
        if ($s -notmatch '^v' -and $s -match '^\d') { return "v$s" }
        return $s
    }

    $targetFrom = & $cleanTag $FromTag
    $targetTo = & $cleanTag $ToTag

    $adj = @{}
    $patchPattern = "^Mobius-Patch-(.+)-to-(.+)-win32-$([regex]::Escape($Arch))\.zip$"

    foreach ($rel in $Releases) {
        if (-not $rel.assets) { continue }
        foreach ($asset in $rel.assets) {
            if ($asset.name -match $patchPattern) {
                $rawFrom = $Matches[1].Trim()
                $rawTo = $Matches[2].Trim()
                $normFrom = & $cleanTag $rawFrom
                $normTo = & $cleanTag $rawTo

                if (-not $adj.ContainsKey($normFrom)) {
                    $adj[$normFrom] = [System.Collections.ArrayList]::new()
                }

                # Avoid duplicate edges to the same destination
                $alreadyExists = $false
                foreach ($existing in $adj[$normFrom]) {
                    if ($existing.ToTagNorm -ieq $normTo) {
                        $alreadyExists = $true
                        break
                    }
                }
                if (-not $alreadyExists) {
                    $null = $adj[$normFrom].Add([pscustomobject]@{
                        FromTag     = $rawFrom
                        ToTag       = $rawTo
                        FromTagNorm = $normFrom
                        ToTagNorm   = $normTo
                        Name        = $asset.name
                        Asset       = $asset
                        Release     = $rel
                        Size        = if ($asset.size) { [long]$asset.size } else { 0 }
                        Url         = if ($asset.browser_download_url) { $asset.browser_download_url } else { $asset.url }
                    })
                }
            }
        }
    }

    if (-not $adj.ContainsKey($targetFrom)) {
        return $null
    }

    # BFS for shortest patch path (fewest hops)
    $queue = [System.Collections.Queue]::new()
    $visited = [System.Collections.Generic.HashSet[string]]::new([System.StringComparer]::OrdinalIgnoreCase)

    $queue.Enqueue([pscustomobject]@{ Current = $targetFrom; Path = @() })
    $null = $visited.Add($targetFrom)

    while ($queue.Count -gt 0) {
        $node = $queue.Dequeue()
        $curr = $node.Current
        $path = $node.Path

        if ($adj.ContainsKey($curr)) {
            foreach ($edge in $adj[$curr]) {
                if ($edge.ToTagNorm -ieq $targetTo) {
                    return ,@($path + @($edge))
                }
                if (-not $visited.Contains($edge.ToTagNorm)) {
                    $null = $visited.Add($edge.ToTagNorm)
                    $queue.Enqueue([pscustomobject]@{
                        Current = $edge.ToTagNorm
                        Path    = @($path + @($edge))
                    })
                }
            }
        }
    }

    return $null
}

function Read-MobiusUtf8Json {
    param([string]$FilePath)
    $raw = [System.IO.File]::ReadAllText($FilePath, [System.Text.UTF8Encoding]::new($false))
    return ($raw | ConvertFrom-Json)
}

function Get-MobiusMissingCoreFiles {
    param([string]$InstallDir)
    $required = @(
        'Mobius.exe',
        'resources\app\package.json',
        'resources\app\product.json',
        'resources\app\out\main.js',
        'resources\app\out\vs\workbench\workbench.desktop.main.js',
        'resources\app\out\vs\sessions\sessions.desktop.main.js'
    )
    $missing = @()
    foreach ($rel in $required) {
        $p = Join-Path $InstallDir $rel
        if (-not (Test-Path -LiteralPath $p -PathType Leaf)) {
            $missing += $rel
        }
    }
    return $missing
}

function Test-MobiusInstallationIntegrity {
    param([string]$InstallDir)
    if (-not $InstallDir -or (-not (Test-Path -LiteralPath $InstallDir -PathType Container))) {
        return $false
    }
    $missing = @(Get-MobiusMissingCoreFiles -InstallDir $InstallDir)
    return ($missing.Count -eq 0)
}

function Copy-MobiusFileWithRetry {
    param(
        [string]$SourcePath,
        [string]$DestinationPath,
        [int]$MaxAttempts = 5,
        [int]$DelayMs = 300
    )
    for ($attempt = 1; $attempt -le $MaxAttempts; $attempt++) {
        try {
            Copy-Item -LiteralPath $SourcePath -Destination $DestinationPath -Force -ErrorAction Stop
            return
        } catch {
            if ($attempt -ge $MaxAttempts) { throw }
            Start-Sleep -Milliseconds ($DelayMs * $attempt)
        }
    }
}

function Apply-MobiusPatch {
    param(
        [string]$InstallDir,
        [string]$PatchZip,
        [string]$ExpectedFromTag,
        [string]$ExpectedToTag,
        [string]$ChainBackupDir = ''
    )

    try {
        Add-Type -AssemblyName System.IO.Compression.FileSystem -ErrorAction SilentlyContinue
    } catch {}

    if (-not (Test-Path $InstallDir)) { return $false }
    if (-not (Test-Path $PatchZip)) { return $false }

    $stagingDir = Join-Path ([System.IO.Path]::GetTempPath()) ('mobius-stage-' + [guid]::NewGuid().ToString('N'))
    $backupDir = Join-Path $InstallDir '.update-backup'

    try {
        Write-Host 'Extracting incremental patch...' -ForegroundColor Cyan
        [System.IO.Compression.ZipFile]::ExtractToDirectory($PatchZip, $stagingDir)

        $manifestPath = Join-Path $stagingDir 'patch-manifest.json'
        if (-not (Test-Path $manifestPath)) {
            Write-Warning 'Incremental patch missing patch-manifest.json.'
            return $false
        }

        $manifest = Read-MobiusUtf8Json -FilePath $manifestPath
        $tagAllowed = $false
        if (-not $manifest.fromTag -or -not $ExpectedFromTag) {
            $tagAllowed = $true
        } elseif ($manifest.fromTag -eq '*' -or ($manifest.fromTag -is [array] -and $manifest.fromTag -contains $ExpectedFromTag)) {
            $tagAllowed = $true
        } elseif ($manifest.fromTag -eq $ExpectedFromTag) {
            $tagAllowed = $true
        }
        if (-not $tagAllowed) {
            Write-Warning "Patch targets $($manifest.fromTag), but local version is $ExpectedFromTag."
            return $false
        }

        Write-Host 'Verifying patch payload integrity...' -ForegroundColor Cyan
        $patchFiles = $manifest.files
        $fileKeys = if ($patchFiles -is [System.Collections.IDictionary]) {
            [string[]]$patchFiles.Keys
        } else {
            [string[]]($patchFiles.PSObject.Properties | ForEach-Object { $_.Name })
        }

        foreach ($rel in $fileKeys) {
            $stagedFile = Join-Path $stagingDir ($rel.Replace('/', '\'))
            if (-not (Test-Path $stagedFile)) {
                Write-Warning "Staged file missing: $rel"
                return $false
            }
            $expectedHash = if ($patchFiles -is [System.Collections.IDictionary]) { $patchFiles[$rel].sha256 } else { $patchFiles.$rel.sha256 }
            $actualHash = Get-FastFileSha256 -FilePath $stagedFile
            if ($actualHash -ne $expectedHash) {
                Write-Warning "Hash check failed on $rel"
                return $false
            }
        }

        # Create safety backup
        Write-Host 'Creating safety backup of modified files...' -ForegroundColor Cyan
        if (Test-Path $backupDir) {
            Remove-Item -LiteralPath $backupDir -Recurse -Force -ErrorAction SilentlyContinue
        }
        New-Item -ItemType Directory -Path $backupDir -Force | Out-Null

        if ($ChainBackupDir) {
            if (-not (Test-Path -LiteralPath $ChainBackupDir)) {
                New-Item -ItemType Directory -Path $ChainBackupDir -Force | Out-Null
            }
            $tagFile = Join-Path $InstallDir '.mobius-installed-tag'
            $tagBackup = Join-Path $ChainBackupDir '.mobius-installed-tag'
            if ((Test-Path -LiteralPath $tagFile) -and (-not (Test-Path -LiteralPath $tagBackup))) {
                Copy-Item -LiteralPath $tagFile -Destination $tagBackup -Force
            }
        }

        foreach ($rel in $fileKeys) {
            $destFile = Join-Path $InstallDir ($rel.Replace('/', '\'))
            if (Test-Path -LiteralPath $destFile) {
                $backupFile = Join-Path $backupDir ($rel.Replace('/', '\'))
                $backupParent = Split-Path $backupFile -Parent
                if (-not (Test-Path $backupParent)) { New-Item -ItemType Directory -Path $backupParent -Force | Out-Null }
                Copy-Item -LiteralPath $destFile -Destination $backupFile -Force

                if ($ChainBackupDir) {
                    $chainBackupFile = Join-Path $ChainBackupDir ($rel.Replace('/', '\'))
                    if (-not (Test-Path -LiteralPath $chainBackupFile)) {
                        $chainBackupParent = Split-Path $chainBackupFile -Parent
                        if (-not (Test-Path $chainBackupParent)) { New-Item -ItemType Directory -Path $chainBackupParent -Force | Out-Null }
                        Copy-Item -LiteralPath $destFile -Destination $chainBackupFile -Force
                    }
                }
            }
        }

        if ($manifest.deleted) {
            foreach ($rel in $manifest.deleted) {
                $destFile = Join-Path $InstallDir ($rel.Replace('/', '\'))
                if (Test-Path -LiteralPath $destFile) {
                    $backupFile = Join-Path $backupDir ($rel.Replace('/', '\'))
                    $backupParent = Split-Path $backupFile -Parent
                    if (-not (Test-Path $backupParent)) { New-Item -ItemType Directory -Path $backupParent -Force | Out-Null }
                    Copy-Item -LiteralPath $destFile -Destination $backupFile -Force

                    if ($ChainBackupDir) {
                        $chainBackupFile = Join-Path $ChainBackupDir ($rel.Replace('/', '\'))
                        if (-not (Test-Path -LiteralPath $chainBackupFile)) {
                            $chainBackupParent = Split-Path $chainBackupFile -Parent
                            if (-not (Test-Path $chainBackupParent)) { New-Item -ItemType Directory -Path $chainBackupParent -Force | Out-Null }
                            Copy-Item -LiteralPath $destFile -Destination $chainBackupFile -Force
                        }
                    }
                }
            }
        }

        if ($ChainBackupDir -and $manifest.added) {
            $addedRecordFile = Join-Path $ChainBackupDir '.added-files.txt'
            foreach ($rel in $manifest.added) {
                $line = $rel.Replace('/', '\')
                [System.IO.File]::AppendAllText($addedRecordFile, $line + [Environment]::NewLine, [System.Text.UTF8Encoding]::new($false))
            }
        }

        # Apply updates
        Write-Host 'Applying differential updates...' -ForegroundColor Cyan
        $appliedSet = [System.Collections.Generic.HashSet[string]]::new([System.StringComparer]::OrdinalIgnoreCase)
        foreach ($rel in $fileKeys) {
            $normRel = $rel.Replace('/', '\').TrimStart('\')
            $null = $appliedSet.Add($normRel)
            $stagedFile = Join-Path $stagingDir $normRel
            $destFile = Join-Path $InstallDir $normRel
            $destParent = Split-Path $destFile -Parent
            if (-not (Test-Path -LiteralPath $destParent)) { New-Item -ItemType Directory -Path $destParent -Force | Out-Null }
            Copy-MobiusFileWithRetry -SourcePath $stagedFile -DestinationPath $destFile
        }

        if ($manifest.deleted) {
            foreach ($rel in $manifest.deleted) {
                $normRel = $rel.Replace('/', '\').TrimStart('\')
                # Guard against NTFS case-only renames where deleting the old casing would remove the new file.
                if ($appliedSet.Contains($normRel)) {
                    continue
                }
                $destFile = Join-Path $InstallDir $normRel
                if (Test-Path -LiteralPath $destFile) {
                    Remove-Item -LiteralPath $destFile -Force -ErrorAction SilentlyContinue
                }
            }
        }

        $missingCore = @(Get-MobiusMissingCoreFiles -InstallDir $InstallDir)
        if ($missingCore.Count -gt 0) {
            throw ("Post-patch verification failed: missing core file(s): " + ($missingCore -join ', '))
        }

        # Update tag file
        $tagToRecord = if ($manifest.toTag) { $manifest.toTag } else { $ExpectedToTag }
        Set-Content -LiteralPath (Join-Path $InstallDir '.mobius-installed-tag') -Value $tagToRecord -Encoding UTF8 -Force

        # Clean up backup on success
        Remove-Item -LiteralPath $backupDir -Recurse -Force -ErrorAction SilentlyContinue
        return $true
    } catch {
        Write-Warning "Patch application error: $($_.Exception.Message)"
        if (Test-Path $backupDir) {
            Write-Host 'Restoring files from safety backup...' -ForegroundColor Yellow
            $backedFiles = Get-ChildItem -LiteralPath $backupDir -Recurse -File
            foreach ($bf in $backedFiles) {
                $rel = $bf.FullName.Substring($backupDir.Length).TrimStart('\', '/')
                $dest = Join-Path $InstallDir $rel
                $destDir = Split-Path $dest -Parent
                if (-not (Test-Path $destDir)) { New-Item -ItemType Directory -Path $destDir -Force | Out-Null }
                Copy-Item -LiteralPath $bf.FullName -Destination $dest -Force
            }
            Remove-Item -LiteralPath $backupDir -Recurse -Force -ErrorAction SilentlyContinue
        }
        return $false
    } finally {
        if (Test-Path $stagingDir) {
            Remove-Item -LiteralPath $stagingDir -Recurse -Force -ErrorAction SilentlyContinue
        }
    }
}


try {
    [Console]::OutputEncoding = [System.Text.Encoding]::UTF8
} catch {}

# Check environment variables for piped execution
if ($env:MOBIUS_FORCE -eq "1" -or $env:MOBIUS_FORCE_UPDATE -eq "1") {
    $Force = $true
}
if ($env:MOBIUS_CHECK -eq "1") {
    $CheckOnly = $true
}

# 1. Detect Architecture
$arch = if ([System.Environment]::Is64BitOperatingSystem) { "x64" } else { "ia32" }

# 2. Detect Local Installation
$installedPath = $null
$installedExe = $null
$installedVer = $null
$installedTag = $null
$installedDate = $null

$candidatePaths = @(
    (Join-Path $env:LOCALAPPDATA "Programs\Mobius"),
    (Join-Path $env:ProgramFiles "Mobius")
)
if ($env:SystemDrive) {
    $candidatePaths += "${env:SystemDrive}\Program Files (x86)\Mobius"
}

# Also inspect PATH for installed mobius
$cmdMobius = Get-Command mobius -ErrorAction SilentlyContinue
if ($cmdMobius -and $cmdMobius.Source) {
    $binDir = Split-Path $cmdMobius.Source -Parent
    $parentDir = Split-Path $binDir -Parent
    if ($parentDir -and ($candidatePaths -notcontains $parentDir)) {
        $candidatePaths = @($parentDir) + $candidatePaths
    }
}

foreach ($p in $candidatePaths) {
    if ($p -and (Test-Path (Join-Path $p "Mobius.exe"))) {
        $installedPath = $p
        $installedExe = Join-Path $p "Mobius.exe"
        break
    }
}

if ($installedExe) {
    try {
        $installedVer = (Get-Item $installedExe).VersionInfo.ProductVersion
    } catch {}

    $tagFile = Join-Path $installedPath ".mobius-installed-tag"
    if (Test-Path $tagFile) {
        $installedTag = (Get-Content $tagFile -Raw -ErrorAction SilentlyContinue).Trim()
    }

    $productJson = Join-Path $installedPath "resources\app\product.json"
    if (Test-Path $productJson) {
        try {
            $pj = Get-Content $productJson -Raw | ConvertFrom-Json
            if (-not $installedVer -and $pj.version) { $installedVer = $pj.version }
            if ($pj.date) { $installedDate = $pj.date }
        } catch {}
    }
}

$isInstalled = [bool]$installedExe
if ($isInstalled) {
    Write-Host "`n=== Mobius: Local Install & Update Check ===" -ForegroundColor Cyan
    Write-Host "  - Install Path: $installedPath" -ForegroundColor DarkGray
    $tagDisplay = if ($installedTag) { "[$installedTag]" } else { "" }
    $verDisplay = if ($installedVer) { $installedVer } else { "Installed" }
    Write-Host "  - Current Version: $verDisplay $tagDisplay" -ForegroundColor DarkGray
    if ($installedDate) {
        Write-Host "  - Local Build Date: $installedDate" -ForegroundColor DarkGray
    }
} else {
    Write-Host "`n=== Installing Mobius for Windows ===" -ForegroundColor Cyan
    Write-Host "Architecture: $arch" -ForegroundColor DarkGray
}

# 3. Query Latest Release Information
Write-Host "`nFetching latest release information from GitHub..." -ForegroundColor Cyan
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12

$downloadUrl = $null
$latestTag = $null
$latestReleaseName = $null
$latestPublishDate = $null
$patchAsset = $null
$patchChain = $null
$fullAsset = $null
$preferredRoute = ''

# First try: Query GitHub REST API (returns full release metadata and asset lists)
try {
    $headers = @{ "User-Agent" = "Mobius-Installer-Windows" }
    $releases = Invoke-RestMethod -Uri "https://api.github.com/repos/$Repo/releases" -Headers $headers -UseBasicParsing -TimeoutSec 15
    foreach ($rel in @($releases)) {
        $asset = $rel.assets | Where-Object { $_.name -like "Mobius-Setup-*-win32-$arch.exe" -or $_.name -like "MobiusSetup.exe" } | Select-Object -First 1
        if ($asset) {
            $fullAsset = $asset
            $downloadUrl = $asset.browser_download_url
            $latestTag = $rel.tag_name
            $latestReleaseName = $rel.name
            $latestPublishDate = $rel.published_at
            break
        }
    }

    if ($installedTag -and $latestTag -and ($installedTag -ne $latestTag)) {
        $foundChain = Find-MobiusPatchChain -Releases @($releases) -FromTag $installedTag -ToTag $latestTag -Arch $arch
        if ($foundChain) {
            $patchChain = @($foundChain)
            if ($patchChain.Count -gt 0) {
                $patchAsset = $patchChain[0].Asset
            }
        }
    }
} catch {
    # GitHub REST API may fail due to rate limiting (60 req/hr unauthenticated) or network blocks
}

# Second try: Bypass API rate limits by resolving 302 redirect from https://github.com/$Repo/releases/latest
if (-not $latestTag -or -not $downloadUrl) {
    $redirectTag = Resolve-MobiusLatestTagFromRedirect -Repo $Repo
    if ($redirectTag) {
        $latestTag = $redirectTag
        $latestReleaseName = $redirectTag
        $downloadUrl = "https://github.com/$Repo/releases/download/$latestTag/MobiusSetup.exe"
        # GitHub's release HTML also publishes checksums when the API is rate limited.
        $fallbackAssets = @{}
        try {
            $page = Invoke-WebRequest -Uri "https://github.com/$Repo/releases/expanded_assets/$latestTag" -UseBasicParsing -TimeoutSec 12
            foreach ($entry in [regex]::Matches($page.Content, 'id="clipboard-button-(sha256:[a-f0-9]{64})"[^>]*aria-label="Copy to clipboard digest for ([a-zA-Z0-9._-]+)"')) {
                $name = $entry.Groups[2].Value
                $fallbackAssets[$name] = [pscustomobject]@{ digest = $entry.Groups[1].Value }
            }
            $fullAsset = $fallbackAssets['MobiusSetup.exe']
        } catch {
            Write-Warning 'Release checksums unavailable. Using direct GitHub downloads only.'
        }
        Write-Host "Resolved latest release via GitHub redirect: $latestTag" -ForegroundColor DarkGray

        # Check if direct 1-hop patch asset is reachable without API quota
        if ($installedTag -and ($installedTag -ne $latestTag)) {
            $candPatchName = "Mobius-Patch-$installedTag-to-$latestTag-win32-$arch.zip"
            $candPatchUrl = "https://github.com/$Repo/releases/download/$latestTag/$candPatchName"
            try {
                if (!$fallbackAssets[$candPatchName]) {
                    $pReq = [System.Net.HttpWebRequest]::Create($candPatchUrl)
                    $pReq.Method = "HEAD"
                    $pReq.UserAgent = "Mobius-Installer-Windows"
                    $pReq.Timeout = 5000
                    $pResp = $pReq.GetResponse()
                    $pResp.Close()
                }
                $patchChain = @([pscustomobject]@{
                    FromTag     = $installedTag
                    ToTag       = $latestTag
                    FromTagNorm = $installedTag
                    ToTagNorm   = $latestTag
                    Name        = $candPatchName
                    Asset       = $fallbackAssets[$candPatchName]
                    Release     = $null
                    Size        = 0
                    Url         = $candPatchUrl
                })
            } catch {}
        }
    }
}

# If both API and redirect failed: abort safely, NEVER fallback to an obsolete hardcoded release!
if (-not $latestTag -or -not $downloadUrl) {
    Write-Warning "Could not fetch latest release information from GitHub (network timeout or rate limit)."
    Write-Warning "Update aborted to prevent downloading an incorrect or obsolete version."
    if ($isInstalled) {
        Write-Host "Mobius remains installed at: $installedPath" -ForegroundColor DarkGray
        Write-Host "Current version: $verDisplay $tagDisplay" -ForegroundColor DarkGray
    }
    $global:LASTEXITCODE = 1
    return
}

Write-Host "Remote Release: $latestTag" -ForegroundColor DarkGray
Write-Host "Download URL: $downloadUrl" -ForegroundColor DarkGray

# 4. Compare Version & Determine Action
$needsUpdate = $false
$updateReason = ""
$skipIncrementalForRepair = $false

if (-not $isInstalled) {
    $needsUpdate = $true
    $updateReason = "FreshInstall"
} elseif ($Force) {
    $needsUpdate = $true
    $updateReason = "ForceReinstall"
} else {
    # Compare installed tag vs latest release tag
    if ($installedTag -and $latestTag) {
        $comp = Compare-MobiusVersion $latestTag $installedTag
        if ($comp -lt 0) {
            # Remote version is older than installed version -> Protect against downgrade
            $needsUpdate = $false
            $updateReason = "DowngradeProtected ($installedTag -> $latestTag)"
            Write-Host "`n[Downgrade Protected] Installed version ($installedTag) is newer than remote release ($latestTag)." -ForegroundColor Yellow
            Write-Host "Update skipped to prevent downgrade. Set `$env:MOBIUS_FORCE=1 if you intended to reinstall." -ForegroundColor DarkGray
        } elseif ($comp -eq 0) {
            $needsUpdate = $false
            $updateReason = "AlreadyLatest ($installedTag)"
        } else {
            $needsUpdate = $true
            $updateReason = "NewerReleaseFound ($installedTag -> $latestTag)"
        }
    } else {
        # No tag recorded previously. Compare dates if available.
        if ($installedDate -and $latestPublishDate) {
            try {
                $locD = [datetime]::Parse($installedDate)
                $remD = [datetime]::Parse($latestPublishDate)
                if ($remD -gt $locD) {
                    $needsUpdate = $true
                    $updateReason = "NewerReleaseFound"
                } else {
                    $needsUpdate = $false
                }
            } catch {
                $needsUpdate = $true
                $updateReason = "InitialTagSync"
            }
        } else {
            $needsUpdate = $true
            $updateReason = "InitialTagSync"
        }
    }
}

if ($isInstalled -and (-not $Force)) {
    $missingBeforeUpdate = @(Get-MobiusMissingCoreFiles -InstallDir $installedPath)
    if ($missingBeforeUpdate.Count -gt 0) {
        $needsUpdate = $true
        $skipIncrementalForRepair = $true
        $updateReason = "RepairCorruptedInstall (missing: $($missingBeforeUpdate -join ', '))"
        Write-Warning "Local Mobius installation is missing core file(s): $($missingBeforeUpdate -join ', '). Full installer will run to repair."
    }
}

if ($CheckOnly) {
    if ($needsUpdate) {
        Write-Host "`n[Update Available] New release: $latestTag ($updateReason)" -ForegroundColor Yellow
    } else {
        Write-Host "`n[Up to Date] Mobius is already up to date ($latestTag)." -ForegroundColor Green
    }
    return
}

# If already up-to-date and not forced, exit gracefully without redundant multi-GB downloads
if (-not $needsUpdate) {
    if ($updateReason -like "DowngradeProtected*") {
        Write-Host "`n[Current Version Retained] Mobius is at $installedTag (remote is $latestTag)." -ForegroundColor Yellow
        Write-Host "  - Install path: $installedPath" -ForegroundColor DarkGray
        Write-Host "  - To force reinstallation, run:" -ForegroundColor DarkGray
        Write-Host "    `$env:MOBIUS_FORCE=1; [Net.ServicePointManager]::SecurityProtocol=[Net.SecurityProtocolType]::Tls12; try{`$m=irm https://raw.githubusercontent.com/2441630833/Mobius/main/scripts/install-win.ps1 -TimeoutSec 10 -ErrorAction Stop}catch{`$m=irm https://mobiusai.si/install-win.ps1 -TimeoutSec 20 -ErrorAction Stop}; iex `$m`n" -ForegroundColor Yellow
        Complete-MobiusInstall -Title 'Mobius is up to date' -Message "Installed: $installedTag. Remote: $latestTag. Downgrade prevented." -InstallPath $installedPath
        return
    }

    Write-Host "`n[Up to Date] Mobius is already current ($latestTag)." -ForegroundColor Green
    Write-Host "  - Install path: $installedPath" -ForegroundColor DarkGray
    Write-Host "  - To force reinstallation or repair, run:" -ForegroundColor DarkGray
        Write-Host "    `$env:MOBIUS_FORCE=1; [Net.ServicePointManager]::SecurityProtocol=[Net.SecurityProtocolType]::Tls12; try{`$m=irm https://raw.githubusercontent.com/2441630833/Mobius/main/scripts/install-win.ps1 -TimeoutSec 10 -ErrorAction Stop}catch{`$m=irm https://mobiusai.si/install-win.ps1 -TimeoutSec 20 -ErrorAction Stop}; iex `$m`n" -ForegroundColor Yellow
    Write-Host "Launch Mobius: run 'mobius' or open it from the Start Menu." -ForegroundColor Cyan
    Complete-MobiusInstall -Title 'Mobius is up to date' -Message "Current release: $latestTag. No update needed." -InstallPath $installedPath
    return
}

# 5. Handle Running Processes Before Update
if ($isInstalled) {
    Write-Host "`n=== Updating Mobius ===" -ForegroundColor Cyan
    Write-Host "Updating from $($installedVer) $($installedTag) to $latestTag..." -ForegroundColor Cyan

    $runningProcs = Get-Process Mobius -ErrorAction SilentlyContinue
    if ($runningProcs) {
        Write-Host "Mobius is running. Requesting workspace save and exit..." -ForegroundColor Yellow
        foreach ($p in $runningProcs) {
            try { $null = $p.CloseMainWindow() } catch {}
        }
        $waitCount = 0
        while ((Get-Process Mobius -ErrorAction SilentlyContinue) -and ($waitCount -lt 10)) {
            Start-Sleep -Milliseconds 500
            $waitCount++
        }
        $stillRunning = Get-Process Mobius -ErrorAction SilentlyContinue
        if ($stillRunning) {
            Write-Host "Closing remaining background processes..." -ForegroundColor DarkGray
            $stillRunning | Stop-Process -Force -ErrorAction SilentlyContinue
            Start-Sleep -Seconds 1
        }
        # Also stop any child processes running out of the install directory that may lock app files.
        $normInstallPrefix = $installedPath.TrimEnd('\') + '\'
        try {
            Get-Process -ErrorAction SilentlyContinue | Where-Object {
                $_.Path -and $_.Path.StartsWith($normInstallPrefix, [System.StringComparison]::OrdinalIgnoreCase)
            } | Stop-Process -Force -ErrorAction SilentlyContinue
        } catch {}
    }
}

# 6-9. Install, verify the result, and always clean up the download.
$targetDir = if ($installedPath) { $installedPath } else { Join-Path $env:LOCALAPPDATA "Programs\Mobius" }
$mobiusExe = Join-Path $targetDir 'Mobius.exe'

$usedIncremental = $false
if ($isInstalled -and (-not $Force) -and (-not $skipIncrementalForRepair) -and $patchChain -and ($patchChain.Count -gt 0)) {
    $chainHopCount = $patchChain.Count
    $totalPatchSize = 0
    foreach ($p in $patchChain) {
        if ($p.Size) { $totalPatchSize += $p.Size }
    }
    $patchSizeMb = [math]::Round($totalPatchSize / 1MB, 2)
    $fullSizeMb = if ($fullAsset -and $fullAsset.size) { [math]::Round($fullAsset.size / 1MB, 2) } else { 0 }

    if ($chainHopCount -gt 1) {
        $pathDesc = "$($patchChain[0].FromTag) -> " + (($patchChain | ForEach-Object { $_.ToTag }) -join ' -> ')
        Write-Host "`n[Incremental Update Available] Found chained differential patches ($chainHopCount hops):" -ForegroundColor Green
        Write-Host "  - Patch Chain        : $pathDesc" -ForegroundColor Cyan
    } else {
        Write-Host "`n[Incremental Update Available] Found differential patch: $($patchChain[0].Name)" -ForegroundColor Green
    }

    if ($patchSizeMb -gt 0 -and $fullSizeMb -gt 0) {
        $savedPct = [math]::Round((1 - ($patchSizeMb / $fullSizeMb)) * 100, 1)
        Write-Host "  - Total Download Size: $patchSizeMb MB" -ForegroundColor Cyan
        Write-Host "  - Full Installer Size: $fullSizeMb MB" -ForegroundColor DarkGray
        Write-Host "  - Bandwidth Saved    : ~$savedPct%!" -ForegroundColor Green
    } elseif ($patchSizeMb -gt 0) {
        Write-Host "  - Total Download Size: $patchSizeMb MB" -ForegroundColor Cyan
    }

    $chainBackupDir = Join-Path $targetDir '.chain-backup'
    if (Test-Path -LiteralPath $chainBackupDir) {
        Remove-Item -LiteralPath $chainBackupDir -Recurse -Force -ErrorAction SilentlyContinue
    }

    try {
        for ($i = 0; $i -lt $patchChain.Count; $i++) {
            $hop = $patchChain[$i]
            $hopNumber = $i + 1
            if ($chainHopCount -gt 1) {
                Write-Host "`nApplying patch step [$hopNumber/$chainHopCount]: $($hop.FromTag) -> $($hop.ToTag)..." -ForegroundColor Cyan
            } else {
                Write-Host "Downloading Mobius incremental update ($($hop.ToTag))..." -ForegroundColor Cyan
            }

            $patchVerified = ($hop.Asset -and ([string]$hop.Asset.digest -match '^sha256:[a-f0-9]{64}$'))
            $tempPatch = Get-MobiusTempAssetPath -Prefix 'MobiusPatch' -Extension '.zip' -Asset $hop.Asset
            $patchDownloaded = $false
            try {
                Save-MobiusAsset $hop.Url $tempPatch $hop.Asset ([ref]$preferredRoute)
                $patchDownloaded = $true

                $stepSuccess = Apply-MobiusPatch `
                    -InstallDir $targetDir `
                    -PatchZip $tempPatch `
                    -ExpectedFromTag $hop.FromTag `
                    -ExpectedToTag $hop.ToTag `
                    -ChainBackupDir $chainBackupDir

                if (-not $stepSuccess) {
                    throw "Step $hopNumber ($($hop.FromTag) -> $($hop.ToTag)) failed to apply cleanly."
                }
            } finally {
                if ($patchDownloaded -or -not $patchVerified) {
                    Remove-Item -LiteralPath $tempPatch -Force -ErrorAction SilentlyContinue
                }
            }
        }

        # All hops succeeded
        $usedIncremental = $true
        Set-Content -LiteralPath (Join-Path $targetDir '.mobius-installed-tag') -Value $latestTag -Encoding UTF8 -Force
        Remove-Item -LiteralPath $chainBackupDir -Recurse -Force -ErrorAction SilentlyContinue
        Write-Host "`nIncremental update applied successfully!" -ForegroundColor Green
    } catch {
        Write-Warning "Incremental update failed: $($_.Exception.Message)"
        if (Test-Path -LiteralPath $chainBackupDir) {
            Write-Host 'Restoring files from safety backup...' -ForegroundColor Yellow
            try {
                $addedRecordFile = Join-Path $chainBackupDir '.added-files.txt'
                if (Test-Path -LiteralPath $addedRecordFile) {
                    $addedLines = [System.IO.File]::ReadAllLines($addedRecordFile, [System.Text.UTF8Encoding]::new($false))
                    foreach ($line in $addedLines) {
                        if ($line -and $line.Trim()) {
                            $targetAdded = Join-Path $targetDir $line.Trim()
                            Remove-Item -LiteralPath $targetAdded -Force -ErrorAction SilentlyContinue
                        }
                    }
                }

                $backedFiles = Get-ChildItem -LiteralPath $chainBackupDir -Recurse -File
                foreach ($bf in $backedFiles) {
                    if ($bf.Name -eq '.added-files.txt') { continue }
                    $rel = $bf.FullName.Substring($chainBackupDir.Length).TrimStart('\', '/')
                    $dest = Join-Path $targetDir $rel
                    $destParent = Split-Path $dest -Parent
                    if (-not (Test-Path -LiteralPath $destParent)) {
                        New-Item -ItemType Directory -Path $destParent -Force | Out-Null
                    }
                    Copy-Item -LiteralPath $bf.FullName -Destination $dest -Force
                }
                if ($installedTag) {
                    Set-Content -LiteralPath (Join-Path $targetDir '.mobius-installed-tag') -Value $installedTag -Encoding UTF8 -Force
                }
            } catch {
                Write-Warning "Safety rollback error: $($_.Exception.Message)"
            } finally {
                Remove-Item -LiteralPath $chainBackupDir -Recurse -Force -ErrorAction SilentlyContinue
            }
        }
        Write-Warning "Falling back to full installer..."
    }
}

if (-not $usedIncremental) {
    $fullVerified = ($fullAsset -and ([string]$fullAsset.digest -match '^sha256:[a-f0-9]{64}$'))
    $tempInstaller = Get-MobiusTempAssetPath -Prefix 'MobiusSetup' -Extension '.exe' -Asset $fullAsset
    $installerDownloaded = $false
    try {
        Write-Host "Downloading Mobius installer ($latestTag)..." -ForegroundColor Cyan
        Save-MobiusAsset $downloadUrl $tempInstaller $fullAsset ([ref]$preferredRoute)
        $installerDownloaded = $true

        Write-Host "Running Mobius Setup (silent installation, please wait)..." -ForegroundColor Cyan
        # Suppress Inno's own launch; only start the app after a verified success.
        $installerArgs = '/VERYSILENT /SUPPRESSMSGBOXES /NORESTART /SP- /MERGETASKS="!runcode" /DIR="' + $targetDir + '"'
        $process = Start-Process -FilePath $tempInstaller -ArgumentList $installerArgs -PassThru
        try {
            $null = $process.Handle
            # Wait for the installer itself, not its entire descendant process tree.
            $process.WaitForExit()
            if ($process.ExitCode -ne 0) {
                throw "Mobius installation failed (exit code $($process.ExitCode)). Keep this terminal and retry."
            }
        } finally {
            $process.Dispose()
        }
        $missingAfterInstall = @(Get-MobiusMissingCoreFiles -InstallDir $targetDir)
        if ($missingAfterInstall.Count -gt 0) {
            throw ("Installer exited but core file(s) are missing: " + ($missingAfterInstall -join ', ') + ". Update was not recorded; retry installation.")
        }
        Set-Content -LiteralPath (Join-Path $targetDir '.mobius-installed-tag') -Value $latestTag -Encoding UTF8 -Force
    } catch {
        $global:LASTEXITCODE = 1
        throw
    } finally {
        if ($installerDownloaded -or -not $fullVerified) {
            Remove-Item -LiteralPath $tempInstaller -Force -ErrorAction SilentlyContinue
        }
    }
}

# 10. Match VS Code's CLI launch: Electron must not attach to this console.
$previousNoAttachConsole = [Environment]::GetEnvironmentVariable('ELECTRON_NO_ATTACH_CONSOLE', 'Process')
try {
    $env:ELECTRON_NO_ATTACH_CONSOLE = '1'
    Start-Process -FilePath $mobiusExe -WorkingDirectory $targetDir
} catch {
    Write-Warning "Mobius installed, but launch failed. Open it from the Start Menu. $($_.Exception.Message)"
} finally {
    [Environment]::SetEnvironmentVariable('ELECTRON_NO_ATTACH_CONSOLE', $previousNoAttachConsole, 'Process')
}

if ($isInstalled) {
    $updateMethod = if ($usedIncremental) { " (incremental patch)" } else { "" }
    $successTitle = 'Mobius updated successfully'
    $successMessage = "Updated to $latestTag$updateMethod. Extensions, settings and workspace data preserved."
    Write-Host "`n[Success] Mobius updated successfully ($latestTag)$updateMethod!" -ForegroundColor Green
    Write-Host "Extensions, settings and workspace data preserved." -ForegroundColor DarkGray
} else {
    $successTitle = 'Mobius installed successfully'
    $successMessage = "Installed $latestTag. Open Mobius from the Start Menu or Desktop."
    Write-Host "`n[Success] Mobius has been installed successfully ($latestTag)!" -ForegroundColor Green
    Write-Host "You can find Mobius in your Start Menu and Desktop." -ForegroundColor DarkGray
}
Write-Host "Enjoy shipping with Mobius!`n" -ForegroundColor Cyan

Complete-MobiusInstall -Title $successTitle -Message $successMessage -InstallPath $targetDir
