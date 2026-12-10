@echo off
setlocal
if exist "%~dp0..\START-MR1-SOURCE.cmd" (
  powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0START-MR1-NATIVE.ps1" -SourceRoot "%~dp0.." -Diagnostics
) else (
  powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0START-MR1-NATIVE.ps1" -Diagnostics
)
set "MR1_RESULT=%ERRORLEVEL%"
if not "%MR1_RESULT%"=="0" pause
exit /b %MR1_RESULT%
