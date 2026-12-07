@echo off
setlocal

cd /d "%~dp0"

if exist "C:\xampp\mysql_start.bat" (
  start "dnkq - XAMPP MySQL" "C:\xampp\mysql_start.bat"
) else (
  echo XAMPP MySQL was not found at C:\xampp.
  echo Start MySQL manually in XAMPP Control Panel, then continue.
  pause
)

timeout /t 5 /nobreak >nul

start "dnkq - Web Server" cmd /k "cd /d ""%~dp0"" && npm.cmd start"

timeout /t 4 /nobreak >nul
start "" "http://localhost:3000"

echo dnkq presentation launcher started.
