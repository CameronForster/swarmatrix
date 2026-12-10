@echo off
setlocal
title Swarmatrix
rem Launch the Swarmatrix dashboard for a Git project on native Windows.
rem   Double-click and enter a project folder, drag a project folder onto this file,
rem   or run:  Start-Swarmatrix.bat "C:\path\to\project" [port]
rem Stop the server with Ctrl+C in this window.

set "OV_HOME=%~dp0"
rem Allow a copy of this file to live elsewhere, such as on the Desktop.
if not exist "%OV_HOME%Start-Windows.ps1" set "OV_HOME=C:\AI\overstory-main\"
if not exist "%OV_HOME%Start-Windows.ps1" (
    echo Cannot find Swarmatrix. Expected Start-Windows.ps1 in %OV_HOME%
    goto :failed
)

set "PROJECT=%~1"
set "PORT=%~2"
if "%PORT%"=="" set "PORT=7321"

rem First run, or dashboard not built yet: run setup once.
set "NEEDS_SETUP="
if not exist "%OV_HOME%ui\dist\index.html" set "NEEDS_SETUP=1"
if not exist "%OV_HOME%.tools\bun\bun-windows-x64\bun.exe" (
    where bun.exe >nul 2>nul || set "NEEDS_SETUP=1"
)
if defined NEEDS_SETUP (
    echo Swarmatrix is not set up yet. Running Setup-Windows.ps1 first...
    powershell -NoProfile -ExecutionPolicy Bypass -File "%OV_HOME%Setup-Windows.ps1"
    if errorlevel 1 goto :failed
)

rem Only one server can use a port. If one is already running, the browser would
rem open that old server instead of this one.
powershell -NoProfile -Command "if (Get-NetTCPConnection -State Listen -LocalPort %PORT% -ErrorAction SilentlyContinue) { exit 1 }"
if errorlevel 1 (
    echo Port %PORT% is already in use, most likely by a Swarmatrix window that is still open.
    echo Close that window with Ctrl+C, then run this again.
    echo To run a second project at the same time, give it another port:
    echo     Start-Swarmatrix.bat "C:\path\to\project" 7400
    goto :failed
)

if "%PROJECT%"=="" set /p "PROJECT=Project folder for the swarm (new or existing, e.g. C:\AI\projects\research): "
if "%PROJECT%"=="" (
    echo No project folder given.
    goto :failed
)
rem Remove quotes pasted along with the path.
set "PROJECT=%PROJECT:"=%"

rem Open the dashboard once the server answers (allows time for first-run init).
start "" /min powershell -NoProfile -WindowStyle Hidden -Command "for ($i = 0; $i -lt 180; $i++) { try { Invoke-WebRequest -UseBasicParsing -TimeoutSec 2 'http://127.0.0.1:%PORT%/healthz' | Out-Null; Start-Process 'http://127.0.0.1:%PORT%'; break } catch { Start-Sleep -Seconds 1 } }"

powershell -NoProfile -ExecutionPolicy Bypass -File "%OV_HOME%Start-Windows.ps1" -ProjectPath "%PROJECT%" -Port %PORT%
if errorlevel 1 goto :failed
exit /b 0

:failed
echo.
echo Swarmatrix did not start. See the messages above.
pause
exit /b 1
