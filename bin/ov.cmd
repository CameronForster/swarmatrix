@echo off
rem Run Overstory from cmd.exe or PowerShell on Windows (the extensionless
rem script next to this one is for Git Bash). Run it inside your project folder,
rem or pass --project "C:\path\to\project".
setlocal
set "OV_HOME=%~dp0.."
set "OV_BUN=%OV_HOME%\.tools\bun\bun-windows-x64\bun.exe"
if not exist "%OV_BUN%" set "OV_BUN=bun.exe"
"%OV_BUN%" "%OV_HOME%\src\index.ts" %*
exit /b %ERRORLEVEL%
