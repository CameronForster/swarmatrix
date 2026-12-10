@echo off
rem Compatibility launcher. Use Start-Swarmatrix.bat for Swarmatrix.
call "%~dp0Start-Swarmatrix.bat" %*
exit /b %ERRORLEVEL%
