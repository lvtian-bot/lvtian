@echo off
echo Starting Lvtian Personal Assistant Server on Windows...
cd /d "%~dp0\.."

echo Building Lvtian server...
call npm run build
if errorlevel 1 (
    echo Server build failed!
    exit /b 1
)

node dist/index.js
pause
