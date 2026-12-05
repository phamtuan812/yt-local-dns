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
echo   This will:
echo     * install Node, Python, Git, Tailscale, NSSM
echo     * clone/update the repo at C:\yt-local-dns
echo     * ask you to log into Tailscale
echo     * lock firewall to the Tailscale interface only
echo     * install a Windows service and start it
echo ==========================================================
echo.
pause

if exist "%~dp0install-vps.ps1" (
    echo [bat] Running LOCAL install-vps.ps1 ...
    powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0install-vps.ps1"
) else (
    echo [bat] Local install-vps.ps1 not found, fetching from GitHub ...
    powershell -NoProfile -ExecutionPolicy Bypass -Command ^
      "iex (Invoke-RestMethod 'https://raw.githubusercontent.com/phamtuan812/yt-local-dns/main/install-vps.ps1')"
)

echo.
echo ==========================================================
echo  Installer finished. Review output above for any [FAIL].
echo ==========================================================
pause
endlocal
