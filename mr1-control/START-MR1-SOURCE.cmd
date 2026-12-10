@echo off
setlocal
cd /d "%~dp0"
where node >nul 2>nul
if errorlevel 1 (
  echo Install Node.js 24 and reopen this launcher.
  pause
  exit /b 1
)
node -e "if(Number(process.versions.node.split('.')[0]) !== 24) process.exit(1)"
if errorlevel 1 (
  echo This source build is tested with Node.js 24. Select that runtime first.
  pause
  exit /b 1
)
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0portable\START-MR1-NATIVE.ps1" -SourceRoot "%~dp0."
set "MR1_RESULT=%ERRORLEVEL%"
if not "%MR1_RESULT%"=="0" pause
exit /b %MR1_RESULT%
