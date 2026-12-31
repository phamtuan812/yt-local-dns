param(
    [switch]$Public,
    [string]$PublicIp = "",
    [switch]$RegenCerts,
    [switch]$AddFirewall,
    [switch]$RemoveFirewall
)

$ErrorActionPreference = "Stop"
$Root = Split-Path -Parent $MyInvocation.MyCommand.Path
Set-Location $Root

function Detect-PublicIp {
    foreach ($u in @("https://api.ipify.org", "https://ifconfig.me/ip", "https://icanhazip.com")) {
        try {
            $ip = (Invoke-RestMethod -Uri $u -TimeoutSec 5).ToString().Trim()
            if ($ip -match '^\d{1,3}(\.\d{1,3}){3}$') { return $ip }
        } catch {}
    }
    return ""
}

$cfgPath = Join-Path $Root "config.json"
$needsCertRegen = $RegenCerts.IsPresent

if (-not (Test-Path $cfgPath)) {
    $examplePath = Join-Path $Root "config.example.json"
    $cfgObj = Get-Content $examplePath -Raw | ConvertFrom-Json
    if ($Public -or $PublicIp) {
        $resolvedPub = if ($PublicIp) { $PublicIp.Trim() } else { Detect-PublicIp }
        if (-not $resolvedPub) {
            throw "Could not auto-detect public IPv4. Pass -PublicIp <YOUR_PUBLIC_IP>."
        }
        $cfgObj.bindIp = "0.0.0.0"
        $cfgObj.publicIp = $resolvedPub
        $cfgObj.allowCellular = $true
        Write-Host "[INIT] Created config.json in PUBLIC mode (bindIp=0.0.0.0, publicIp=$resolvedPub)"
    } else {
        $lanIp = (Get-NetIPAddress -AddressFamily IPv4 |
            Where-Object { $_.IPAddress -match '^(192\.168\.|10\.|172\.(1[6-9]|2[0-9]|3[0-1])\.)' -and $_.InterfaceAlias -notlike '*Loopback*' } |
            Select-Object -First 1 -ExpandProperty IPAddress)
        $cfgObj.bindIp = "0.0.0.0"
        $cfgObj.publicIp = if ($lanIp) { $lanIp } else { "192.168.1.100" }
        $cfgObj.allowCellular = $false
        Write-Host "[INIT] Created config.json in LAN mode (bindIp=0.0.0.0, advertiseIp=$($cfgObj.publicIp))"
    }
    $jsonOut = $cfgObj | ConvertTo-Json -Depth 10
    [System.IO.File]::WriteAllText($cfgPath, $jsonOut, (New-Object System.Text.UTF8Encoding $false))
    $needsCertRegen = $true
} elseif ($Public -or $PublicIp) {
    $cfgObj = Get-Content $cfgPath -Raw | ConvertFrom-Json
    $resolvedPub = if ($PublicIp) { $PublicIp.Trim() } else { Detect-PublicIp }
    if (-not $resolvedPub) {
        throw "Could not auto-detect public IPv4. Pass -PublicIp <YOUR_PUBLIC_IP>."
    }
    $oldPub = if ($cfgObj.PSObject.Properties['publicIp']) { $cfgObj.publicIp } else { "" }
    $cfgObj.bindIp = "0.0.0.0"
    if ($cfgObj.PSObject.Properties['publicIp']) {
        $cfgObj.publicIp = $resolvedPub
    } else {
        $cfgObj | Add-Member -NotePropertyName publicIp -NotePropertyValue $resolvedPub
    }
    if ($cfgObj.PSObject.Properties['allowCellular']) {
        $cfgObj.allowCellular = $true
    } else {
        $cfgObj | Add-Member -NotePropertyName allowCellular -NotePropertyValue $true
    }
    if (-not $cfgObj.PSObject.Properties['allowPublicRecursiveDns']) {
        $cfgObj | Add-Member -NotePropertyName allowPublicRecursiveDns -NotePropertyValue $false
    }
    $jsonOut = $cfgObj | ConvertTo-Json -Depth 10
    [System.IO.File]::WriteAllText($cfgPath, $jsonOut, (New-Object System.Text.UTF8Encoding $false))
    Write-Host "[CFG] Updated config.json -> PUBLIC mode (bindIp=0.0.0.0, publicIp=$resolvedPub, Wi-Fi + 4G/5G)"
    if ($oldPub -ne $resolvedPub) { $needsCertRegen = $true }
} else {
    # Auto-refresh stale private LAN IP if the PC moved to another Wi-Fi/subnet
    $cfgObj = Get-Content $cfgPath -Raw | ConvertFrom-Json
    $curPub = if ($cfgObj.PSObject.Properties['publicIp']) { [string]$cfgObj.publicIp } else { "" }
    if ($curPub -match '^(192\.168\.|10\.|172\.(1[6-9]|2[0-9]|3[0-1])\.)') {
        $localIps = @(Get-NetIPAddress -AddressFamily IPv4 -ErrorAction SilentlyContinue |
            Where-Object { $_.IPAddress -match '^(192\.168\.|10\.|172\.(1[6-9]|2[0-9]|3[0-1])\.)' -and $_.InterfaceAlias -notlike '*Loopback*' -and $_.InterfaceAlias -notlike '*Tailscale*' } |
            Select-Object -ExpandProperty IPAddress)
        if ($localIps.Count -gt 0 -and ($localIps -notcontains $curPub)) {
            $wifiIp = (Get-NetIPAddress -AddressFamily IPv4 -ErrorAction SilentlyContinue |
                Where-Object { $_.InterfaceAlias -like '*Wi-Fi*' -and $_.IPAddress -match '^(192\.168\.|10\.|172\.(1[6-9]|2[0-9]|3[0-1])\.)' } |
                Select-Object -First 1 -ExpandProperty IPAddress)
            $newLanIp = if ($wifiIp) { $wifiIp } else { $localIps[0] }
            $cfgObj.publicIp = $newLanIp
            $jsonOut = $cfgObj | ConvertTo-Json -Depth 10
            [System.IO.File]::WriteAllText($cfgPath, $jsonOut, (New-Object System.Text.UTF8Encoding $false))
            Write-Host "[CFG] Detected LAN IP change ($curPub -> $newLanIp); regenerating certs & profiles..."
            $needsCertRegen = $true
        }
    }
}

$cfg = Get-Content $cfgPath -Raw | ConvertFrom-Json

if ($RemoveFirewall) {
    Get-NetFirewallRule -DisplayName "YT-Local-DNS-*" -ErrorAction SilentlyContinue | Remove-NetFirewallRule
    Write-Host "[FW] Removed YT-Local-DNS-* firewall rules."
    exit 0
}

if ($AddFirewall) {
    Get-NetFirewallRule -DisplayName "YT-Local-DNS-*" -ErrorAction SilentlyContinue | Remove-NetFirewallRule
    $hasPublic = $Public.IsPresent -or [bool]$PublicIp -or (@(Get-NetConnectionProfile -ErrorAction SilentlyContinue | Where-Object { $_.NetworkCategory -eq 'Public' }).Count -gt 0)
    $fwProfile = if ($hasPublic) { "Any" } else { "Private" }
    New-NetFirewallRule -DisplayName "YT-Local-DNS-UDP53"  -Direction Inbound -Action Allow -Protocol UDP -LocalPort $cfg.dnsPort    -Profile $fwProfile | Out-Null
    New-NetFirewallRule -DisplayName "YT-Local-DNS-TCP53"  -Direction Inbound -Action Allow -Protocol TCP -LocalPort $cfg.dnsPort    -Profile $fwProfile | Out-Null
    New-NetFirewallRule -DisplayName "YT-Local-DNS-DoT853" -Direction Inbound -Action Allow -Protocol TCP -LocalPort $cfg.dotPort    -Profile $fwProfile | Out-Null
    New-NetFirewallRule -DisplayName "YT-Local-DNS-HTTPS"  -Direction Inbound -Action Allow -Protocol TCP -LocalPort $cfg.httpsPort  -Profile $fwProfile | Out-Null
    New-NetFirewallRule -DisplayName "YT-Local-DNS-Portal" -Direction Inbound -Action Allow -Protocol TCP -LocalPort $cfg.portalPort -Profile $fwProfile | Out-Null
    Write-Host "[FW] Added inbound rules (Profile=$fwProfile) for ports $($cfg.dnsPort), $($cfg.dotPort), $($cfg.httpsPort), $($cfg.portalPort)."
}

if ($needsCertRegen -or -not (Test-Path (Join-Path $Root "certs\server.crt"))) {
    Write-Host "[INIT] Generating isolated certs & iOS .mobileconfig profiles..."
    python (Join-Path $Root "gen_certs.py")
}

Write-Host "[RUN] Starting YT-Local-DNS server..."
node (Join-Path $Root "server.js")
