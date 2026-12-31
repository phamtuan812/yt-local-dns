#Requires -RunAsAdministrator
param(
    [switch]$Public,
    [string]$PublicIp = ""
)
$ErrorActionPreference = "Stop"
$ProgressPreference    = "SilentlyContinue"   # <-- makes Invoke-WebRequest 10-50x faster on PS 5.1
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12

function Section($msg) { Write-Host ""; Write-Host "==== $msg ====" -ForegroundColor Cyan }
function Ok($msg)      { Write-Host "[ OK ] $msg" -ForegroundColor Green }
function Info($msg)    { Write-Host "[INFO] $msg" -ForegroundColor Yellow }
function Fail($msg)    { Write-Host "[FAIL] $msg" -ForegroundColor Red }

function Download-File($url, $out) {
    # BITS is the fastest; fallback to WebClient then Invoke-WebRequest
    try {
        Import-Module BitsTransfer -ErrorAction Stop
        Start-BitsTransfer -Source $url -Destination $out -ErrorAction Stop
        return
    } catch {}
    try {
        (New-Object System.Net.WebClient).DownloadFile($url, $out)
        return
    } catch {}
    Invoke-WebRequest -Uri $url -OutFile $out -UseBasicParsing
}

$Root    = "C:\yt-local-dns"
$RepoUrl = "https://github.com/phamtuan812/yt-local-dns.git"

# Windows Server does not ship AppX / Microsoft Store runtime, so Add-AppxPackage
# on the ~118MB AppInstaller.msixbundle will fail. Skip winget bootstrap there.
$IsWinServer = $false
try { $IsWinServer = (Get-CimInstance Win32_OperatingSystem).ProductType -ne 1 } catch {}

# -------------------------------------------------------------------
Section "Checking Winget"
# -------------------------------------------------------------------
$HasWinget = $null -ne (Get-Command winget -ErrorAction SilentlyContinue)
if (-not $HasWinget) {
    if ($IsWinServer) {
        Info "Windows Server detected -> skipping winget bootstrap, using direct downloads."
    } else {
        Info "Winget missing. Installing App Installer (~120MB)..."
        try {
            $url = "https://aka.ms/getwinget"
            $out = "$env:TEMP\AppInstaller.msixbundle"
            Download-File $url $out
            Add-AppxPackage -Path $out
            $HasWinget = $null -ne (Get-Command winget -ErrorAction SilentlyContinue)
        } catch { Info "Winget install failed, falling back to direct downloads." }
    }
}

# -------------------------------------------------------------------
Section "Installing Node.js LTS"
# -------------------------------------------------------------------
if (-not (Get-Command node -ErrorAction SilentlyContinue)) {
    if ($HasWinget) {
        winget install -e --id OpenJS.NodeJS.LTS --accept-package-agreements --accept-source-agreements --silent
    } else {
        $nodeUrl = "https://nodejs.org/dist/v20.18.1/node-v20.18.1-x64.msi"
        $nodeMsi = "$env:TEMP\node.msi"
        Download-File $nodeUrl $nodeMsi
        Start-Process msiexec.exe -Wait -ArgumentList "/i `"$nodeMsi`" /qn /norestart"
    }
    $env:Path = [System.Environment]::GetEnvironmentVariable("Path","Machine") + ";" + [System.Environment]::GetEnvironmentVariable("Path","User")
    Ok "Node installed."
} else { Ok "Node already installed." }

# -------------------------------------------------------------------
Section "Installing Python 3.12"
# -------------------------------------------------------------------
if (-not (Get-Command python -ErrorAction SilentlyContinue)) {
    if ($HasWinget) {
        winget install -e --id Python.Python.3.12 --accept-package-agreements --accept-source-agreements --silent
    } else {
        $pyUrl = "https://www.python.org/ftp/python/3.12.7/python-3.12.7-amd64.exe"
        $pyExe = "$env:TEMP\python.exe"
        Download-File $pyUrl $pyExe
        Start-Process $pyExe -Wait -ArgumentList "/quiet InstallAllUsers=1 PrependPath=1"
    }
    $env:Path = [System.Environment]::GetEnvironmentVariable("Path","Machine") + ";" + [System.Environment]::GetEnvironmentVariable("Path","User")
    Ok "Python installed."
} else { Ok "Python already installed." }

# -------------------------------------------------------------------
Section "Installing Git"
# -------------------------------------------------------------------
if (-not (Get-Command git -ErrorAction SilentlyContinue)) {
    if ($HasWinget) {
        winget install -e --id Git.Git --accept-package-agreements --accept-source-agreements --silent
    } else {
        $gitUrl = "https://github.com/git-for-windows/git/releases/download/v2.47.1.windows.1/Git-2.47.1-64-bit.exe"
        $gitExe = "$env:TEMP\git.exe"
        Download-File $gitUrl $gitExe
        Start-Process $gitExe -Wait -ArgumentList "/VERYSILENT /NORESTART"
    }
    $env:Path = [System.Environment]::GetEnvironmentVariable("Path","Machine") + ";" + [System.Environment]::GetEnvironmentVariable("Path","User")
    Ok "Git installed."
} else { Ok "Git already installed." }

# -------------------------------------------------------------------
Section "Installing Tailscale"
# -------------------------------------------------------------------
if ($Public -or $PublicIp) {
    Info "PUBLIC mode requested -> skipping Tailscale installation."
} elseif (-not (Get-Command tailscale -ErrorAction SilentlyContinue)) {
    if ($HasWinget) {
        winget install -e --id Tailscale.Tailscale --accept-package-agreements --accept-source-agreements --silent
    } else {
        $tsUrl = "https://pkgs.tailscale.com/stable/tailscale-setup-latest.exe"
        $tsExe = "$env:TEMP\tailscale.exe"
        Download-File $tsUrl $tsExe
        Start-Process $tsExe -Wait -ArgumentList "/S"
    }
    $env:Path = [System.Environment]::GetEnvironmentVariable("Path","Machine") + ";" + [System.Environment]::GetEnvironmentVariable("Path","User")
    Ok "Tailscale installed."
} else { Ok "Tailscale already installed." }

# -------------------------------------------------------------------
Section "Installing NSSM (service manager)"
# -------------------------------------------------------------------
$NssmDir = "C:\nssm"
$NssmExe = "$NssmDir\nssm.exe"
if (-not (Test-Path $NssmExe)) {
    $nssmZip = "$env:TEMP\nssm.zip"
    Download-File "https://nssm.cc/release/nssm-2.24.zip" $nssmZip
    Expand-Archive -Path $nssmZip -DestinationPath "$env:TEMP\nssm-ext" -Force
    New-Item -ItemType Directory -Force -Path $NssmDir | Out-Null
    Copy-Item "$env:TEMP\nssm-ext\nssm-2.24\win64\nssm.exe" $NssmExe -Force
    Ok "NSSM installed at $NssmExe"
} else { Ok "NSSM already present." }

# -------------------------------------------------------------------
Section "Cloning yt-local-dns repo"
# -------------------------------------------------------------------
if (-not (Test-Path $Root)) {
    git clone $RepoUrl $Root
    Ok "Repo cloned to $Root"
} else {
    Info "Repo exists, pulling latest..."
    Push-Location $Root; git pull; Pop-Location
}

# -------------------------------------------------------------------
Section "npm install + pip install"
# -------------------------------------------------------------------
Push-Location $Root
if (Test-Path (Join-Path $Root "package.json")) {
    & npm install --no-fund --no-audit
} else {
    Info "No package.json -> server uses built-in Node modules only, skipping npm install."
}
& python -m pip install --upgrade pip
& python -m pip install cryptography
Pop-Location
Ok "Dependencies installed."

# -------------------------------------------------------------------
Section "Resolving target IP & Writing config.json (UTF-8 no BOM)"
# -------------------------------------------------------------------
$TargetIp = ""
$BindTarget = "0.0.0.0"

if ($Public -or $PublicIp) {
    if ($PublicIp) {
        $TargetIp = $PublicIp.Trim()
    } else {
        foreach ($u in @("https://api.ipify.org", "https://ifconfig.me/ip", "https://icanhazip.com")) {
            try {
                $cand = (Invoke-RestMethod -Uri $u -TimeoutSec 6).ToString().Trim()
                if ($cand -match '^\d{1,3}(\.\d{1,3}){3}$') { $TargetIp = $cand; break }
            } catch {}
        }
    }
    if (-not $TargetIp) { Fail "Could not auto-detect public IPv4. Re-run with -PublicIp <IP>."; exit 1 }
    Ok "Public IP: $TargetIp (bindIp=0.0.0.0, Wi-Fi + 4G/5G enabled)"
} else {
    try { $TargetIp = (& tailscale ip -4 2>$null | Select-Object -First 1) } catch {}
    if ($TargetIp) { $TargetIp = $TargetIp.Trim() }
    if (-not $TargetIp) {
        Info "Running 'tailscale up'. A login URL will be printed BELOW."
        Info "Open that URL on YOUR LOCAL machine to authorize this VPS, then come back here."
        Write-Host ""
        & tailscale up --accept-dns=false --accept-routes
        Write-Host ""
        Start-Sleep -Seconds 2
        try { $TargetIp = (& tailscale ip -4 2>$null | Select-Object -First 1) } catch {}
        if ($TargetIp) { $TargetIp = $TargetIp.Trim() }
    }
    if (-not $TargetIp) { Fail "Could not get Tailscale IP. Run 'tailscale status' manually and re-run this script."; exit 1 }
    $BindTarget = $TargetIp
    Ok "Tailscale IP: $TargetIp"
}

$examplePath = Join-Path $Root "config.example.json"
$cfgPath     = Join-Path $Root "config.json"
$cfgObj = Get-Content $examplePath -Raw | ConvertFrom-Json
$cfgObj.bindIp = $BindTarget
$cfgObj.publicIp = $TargetIp
$cfgObj.allowCellular = $true
$cfgObj.allowPublicRecursiveDns = $false
$raw = $cfgObj | ConvertTo-Json -Depth 10
[System.IO.File]::WriteAllText($cfgPath, $raw, (New-Object System.Text.UTF8Encoding $false))
Ok "config.json written (bindIp=$BindTarget, publicIp=$TargetIp)"

# -------------------------------------------------------------------
Section "Firewall rules"
# -------------------------------------------------------------------
Get-NetFirewallRule -DisplayName "YT-Local-DNS-*" -EA SilentlyContinue | Remove-NetFirewallRule
if ($Public -or $PublicIp) {
    foreach ($p in @(@{Port=53;Proto="UDP";Name="UDP53"},
                     @{Port=53;Proto="TCP";Name="TCP53"},
                     @{Port=853;Proto="TCP";Name="DoT853"},
                     @{Port=443;Proto="TCP";Name="HTTPS"},
                     @{Port=8088;Proto="TCP";Name="Portal"})) {
        New-NetFirewallRule -DisplayName "YT-Local-DNS-$($p.Name)" -Direction Inbound -Action Allow `
            -Protocol $p.Proto -LocalPort $p.Port -Profile Any | Out-Null
    }
    Ok "Firewall opened on Profile=Any (Public + Private). Open TCP 443/853/8088 & UDP 53 in your cloud Security Group too."
} else {
    $tsIf = (Get-NetAdapter | Where-Object { $_.InterfaceDescription -like "*Tailscale*" -or $_.Name -like "*Tailscale*" } | Select-Object -First 1).InterfaceAlias
    if (-not $tsIf) { Fail "Tailscale network interface not found."; exit 1 }
    foreach ($p in @(@{Port=53;Proto="UDP";Name="UDP53"},
                     @{Port=53;Proto="TCP";Name="TCP53"},
                     @{Port=853;Proto="TCP";Name="DoT853"},
                     @{Port=443;Proto="TCP";Name="HTTPS"},
                     @{Port=8088;Proto="TCP";Name="Portal"})) {
        New-NetFirewallRule -DisplayName "YT-Local-DNS-$($p.Name)" -Direction Inbound -Action Allow `
            -Protocol $p.Proto -LocalPort $p.Port -InterfaceAlias $tsIf | Out-Null
    }
    Ok "Firewall locked to Tailscale interface: $tsIf"
}

# -------------------------------------------------------------------
Section "Generating certs"
# -------------------------------------------------------------------
Push-Location $Root
& python gen_certs.py
Pop-Location
Ok "Certs generated."

# -------------------------------------------------------------------
Section "Installing Windows Service (YtLocalDns)"
# -------------------------------------------------------------------
$svcName = "YtLocalDns"
$nodePath = (Get-Command node).Source

# Invoke NSSM directly (never via cmd /c, which strips outer quotes when paths
# like "C:\Program Files\nodejs\node.exe" contain spaces). Temporarily relax
# ErrorActionPreference so NSSM's stderr warnings don't become terminating errors.
function Run-Nssm {
    param(
        [string[]]$NssmArgs,
        [switch]$IgnoreError
    )
    $prevEap = $ErrorActionPreference
    $ErrorActionPreference = "Continue"
    try {
        $output = & $NssmExe @NssmArgs 2>&1
        $code = $LASTEXITCODE
    } finally {
        $ErrorActionPreference = $prevEap
    }
    if (-not $IgnoreError -and $code -ne 0) {
        $msg = ($output | ForEach-Object { $_.ToString() }) -join " "
        Fail "NSSM failed (exit=$code): nssm $($NssmArgs -join ' ') -> $msg"
        exit 1
    }
    return $code
}

Run-Nssm -NssmArgs @("stop",   $svcName) -IgnoreError | Out-Null
Run-Nssm -NssmArgs @("remove", $svcName, "confirm") -IgnoreError | Out-Null
# Kill any stray node.exe still running server.js from $Root so ports 53/443/853/8088 are free
try {
    Get-CimInstance Win32_Process -Filter "Name='node.exe'" -ErrorAction SilentlyContinue |
        Where-Object { $_.CommandLine -and $_.CommandLine -like "*server.js*" } |
        ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
} catch {}
Start-Sleep -Seconds 1

# Clear old error log before starting so failure diagnostics show only this launch
Remove-Item "$Root\service.err" -Force -ErrorAction SilentlyContinue

Run-Nssm -NssmArgs @("install", $svcName, $nodePath, "$Root\server.js") | Out-Null
Run-Nssm -NssmArgs @("set", $svcName, "AppDirectory",   $Root) | Out-Null
Run-Nssm -NssmArgs @("set", $svcName, "Start",          "SERVICE_AUTO_START") | Out-Null
Run-Nssm -NssmArgs @("set", $svcName, "AppStdout",      "$Root\service.log") | Out-Null
Run-Nssm -NssmArgs @("set", $svcName, "AppStderr",      "$Root\service.err") | Out-Null
Run-Nssm -NssmArgs @("set", $svcName, "AppRotateFiles", "1") | Out-Null
Run-Nssm -NssmArgs @("set", $svcName, "AppRotateBytes", "10485760") | Out-Null
$startCode = Run-Nssm -NssmArgs @("start", $svcName) -IgnoreError

Start-Sleep -Seconds 3
$svc = Get-Service $svcName -ErrorAction SilentlyContinue
if ($startCode -eq 0 -and $svc -and $svc.Status -eq "Running") {
    Ok "Service $svcName is running."
} else {
    $st = if ($svc) { $svc.Status } else { "NOT_INSTALLED" }
    Fail "Service not running (status: $st, nssm start exit=$startCode). Check $Root\service.err"
    if (Test-Path "$Root\service.err") {
        Write-Host "--- $Root\service.err ---" -ForegroundColor Yellow
        Get-Content "$Root\service.err" -Tail 30
    }
    if (Test-Path "$Root\service.log") {
        Write-Host "--- $Root\service.log (last 15) ---" -ForegroundColor Yellow
        Get-Content "$Root\service.log" -Tail 15
    }
    Write-Host "--- Ports 53/443/853/8088 currently in use ---" -ForegroundColor Yellow
    Get-NetTCPConnection -State Listen -LocalPort 53,443,853,8088 -ErrorAction SilentlyContinue |
        Select-Object LocalAddress, LocalPort, OwningProcess, @{n='Process';e={(Get-Process -Id $_.OwningProcess -EA SilentlyContinue).ProcessName}} |
        Format-Table -AutoSize
    Get-NetUDPEndpoint -LocalPort 53 -ErrorAction SilentlyContinue |
        Select-Object LocalAddress, LocalPort, OwningProcess, @{n='Process';e={(Get-Process -Id $_.OwningProcess -EA SilentlyContinue).ProcessName}} |
        Format-Table -AutoSize
    exit 1
}

# -------------------------------------------------------------------
Section "DONE"
# -------------------------------------------------------------------
Write-Host ""
Write-Host "Server Advertise IP      : $TargetIp" -ForegroundColor Green
Write-Host "Portal URL               : http://$TargetIp`:8088" -ForegroundColor Green
Write-Host "DNS to set (if manual)   : $TargetIp" -ForegroundColor Green
Write-Host ""
Write-Host "Next steps on iPhone:" -ForegroundColor Cyan
if ($Public -or $PublicIp) {
    Write-Host "  1. Safari -> http://$TargetIp`:8088 -> download Split-DoH + Root CA (Wi-Fi + 4G/5G)"
    Write-Host "  2. Settings -> General -> VPN & Device Management -> install profile"
    Write-Host "  3. Settings -> General -> About -> Certificate Trust Settings -> trust YT-Local-DNS Root CA"
    Write-Host "  4. Reopen YouTube app (works on both Wi-Fi and 4G/5G without Tailscale)"
} else {
    Write-Host "  1. App Store -> install Tailscale -> login same account -> toggle ON"
    Write-Host "  2. Safari -> http://$TargetIp`:8088 -> download Split-DoH + Root CA -> install -> trust Root CA"
    Write-Host "  3. Reopen YouTube app to test"
}
Write-Host ""
Write-Host "Logs: $Root\service.log  /  $Root\service.err"
Write-Host "Restart service: Restart-Service $svcName"
