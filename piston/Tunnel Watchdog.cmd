@echo off
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0tunnel-watchdog.ps1"
echo.
pause
