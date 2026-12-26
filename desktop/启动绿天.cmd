@echo off
setlocal
cd /d "%~dp0"
call npm run build
if errorlevel 1 (
    pause
    exit /b 1
)
call node_modules\.bin\electron.cmd .
