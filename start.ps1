param(
    [switch]$RegenCerts,
    [switch]$AddFirewall,
    [switch]$RemoveFirewall
)

$ErrorActionPreference = "Stop"
$Root = Split-Path -Parent $MyInvocation.MyCommand.Path
Set-Location $Root

$cfgPath = Join-Path $Root "config.json"
if (-not (Test-Path $cfgPath)) {
    $examplePath = Join-Path $Root "config.example.json"
    $lanIp = (Get-NetIPAddress -AddressFamily IPv4 |
        Where-Object { $_.IPAddress -match '^(192\.168\.|10\.|172\.(1[6-9]|2[0-9]|3[0-1])\.)' -and $_.InterfaceAlias -notlike '*Loopback*' } |
        Select-Object -First 1 -ExpandProperty IPAddress)
    $rawCfg = Get-Content $examplePath -Raw
    if ($lanIp) {
        $rawCfg = $rawCfg -replace '"bindIp":\s*"[^"]+"', "`"bindIp`": `"$lanIp`""
        Write-Host "[INIT] Created config.json with detected LAN IP: $lanIp"
    } else {
        Write-Host "[INIT] Created config.json from config.example.json — update bindIp to your LAN IP."
    }
    Set-Content -Path $cfgPath -Value $rawCfg -Encoding UTF8
}

$cfg = Get-Content $cfgPath -Raw | ConvertFrom-Json

if ($RemoveFirewall) {
    Get-NetFirewallRule -DisplayName "YT-Local-DNS-*" -ErrorAction SilentlyContinue | Remove-NetFirewallRule
    Write-Host "[FW] Removed YT-Local-DNS-* firewall rules."
    exit 0
}

if ($AddFirewall) {
    Get-NetFirewallRule -DisplayName "YT-Local-DNS-*" -ErrorAction SilentlyContinue | Remove-NetFirewallRule
    New-NetFirewallRule -DisplayName "YT-Local-DNS-UDP53"  -Direction Inbound -Action Allow -Protocol UDP -LocalPort $cfg.dnsPort    -Profile Private | Out-Null
    New-NetFirewallRule -DisplayName "YT-Local-DNS-TCP53"  -Direction Inbound -Action Allow -Protocol TCP -LocalPort $cfg.dnsPort    -Profile Private | Out-Null
    New-NetFirewallRule -DisplayName "YT-Local-DNS-DoT853" -Direction Inbound -Action Allow -Protocol TCP -LocalPort $cfg.dotPort    -Profile Private | Out-Null
    New-NetFirewallRule -DisplayName "YT-Local-DNS-HTTPS"  -Direction Inbound -Action Allow -Protocol TCP -LocalPort $cfg.httpsPort  -Profile Private | Out-Null
    New-NetFirewallRule -DisplayName "YT-Local-DNS-Portal" -Direction Inbound -Action Allow -Protocol TCP -LocalPort $cfg.portalPort -Profile Private | Out-Null
    Write-Host "[FW] Added Private-network inbound rules for ports $($cfg.dnsPort), $($cfg.dotPort), $($cfg.httpsPort), $($cfg.portalPort)."
}

if ($RegenCerts -or -not (Test-Path (Join-Path $Root "certs\server.crt"))) {
    Write-Host "[INIT] Generating isolated certs & iOS .mobileconfig profiles..."
    python (Join-Path $Root "gen_certs.py")
}

Write-Host "[RUN] Starting YT-Local-DNS server..."
node (Join-Path $Root "server.js")
