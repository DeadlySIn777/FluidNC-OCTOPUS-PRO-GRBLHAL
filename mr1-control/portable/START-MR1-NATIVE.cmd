@echo off
setlocal
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0START-MR1-NATIVE.ps1"
set "MR1_RESULT=%ERRORLEVEL%"
if not "%MR1_RESULT%"=="0" pause
exit /b %MR1_RESULT%
