@echo off
chcp 65001 >nul
cd /d "%~dp0"
title سوق الخطاط
if not exist node_modules (
  echo تنزيل المكتبات لأول مرة...
  call npm install
)
start "Souq Server" cmd /k node server.mjs %*
timeout /t 2 /nobreak >nul

set "BROWSER=%ProgramFiles%\Google\Chrome\Application\chrome.exe"
if not exist "%BROWSER%" set "BROWSER=%ProgramFiles(x86)%\Google\Chrome\Application\chrome.exe"
if not exist "%BROWSER%" set "BROWSER=%LocalAppData%\Google\Chrome\Application\chrome.exe"
if not exist "%BROWSER%" set "BROWSER=%ProgramFiles(x86)%\Microsoft\Edge\Application\msedge.exe"
if not exist "%BROWSER%" set "BROWSER=%ProgramFiles%\Microsoft\Edge\Application\msedge.exe"

start "" "%BROWSER%" --user-data-dir="%TEMP%\souq-chrome" --autoplay-policy=no-user-gesture-required --disable-background-timer-throttling --disable-renderer-backgrounding --disable-backgrounding-occluded-windows --no-first-run --app=http://localhost:8080/ --window-size=540,960
