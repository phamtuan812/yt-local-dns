@echo off
setlocal

:: --- self-elevate to Administrator ---
net session >nul 2>&1
if %errorLevel% neq 0 (
    echo Requesting Administrator privileges...
    powershell -NoProfile -Command "Start-Process -FilePath '%~f0' -Verb RunAs"
    exit /b
)

title YT-Local-DNS VPS Installer
cd /d "%~dp0"

echo.
echo ==========================================================
echo   YT-Local-DNS - one-shot VPS installer
echo   Modes:
echo     [1] Public IP (Wi-Fi + 4G/5G directly, no Tailscale)
echo     [2] Tailscale VPN (private interface only)
echo ==========================================================
echo.
set /p MODE="Choose mode [1=Public, 2=Tailscale, default=1]: "
if "%MODE%"=="" set MODE=1

if "%MODE%"=="1" (
    set PS_ARGS=-Public
) else (
    set PS_ARGS=
)

if exist "%~dp0install-vps.ps1" (
    echo [bat] Running LOCAL install-vps.ps1 %PS_ARGS% ...
    powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0install-vps.ps1" %PS_ARGS%
) else (
    echo [bat] Local install-vps.ps1 not found, fetching from GitHub ...
    powershell -NoProfile -ExecutionPolicy Bypass -Command ^
      "$s = Invoke-RestMethod 'https://raw.githubusercontent.com/phamtuan812/yt-local-dns/main/install-vps.ps1'; $f = Join-Path $env:TEMP 'yt-install-vps.ps1'; [IO.File]::WriteAllText($f, $s); & $f %PS_ARGS%"
)

echo.
echo ==========================================================
echo  Installer finished. Review output above for any [FAIL].
echo ==========================================================
pause
endlocal
