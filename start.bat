@echo off
setlocal
title DigiCN WACP
cd /d "%~dp0"

where node >nul 2>nul
if errorlevel 1 (
  echo Node.js 18 or newer is required. Install it from https://nodejs.org
  pause
  exit /b 1
)
where npx >nul 2>nul
if errorlevel 1 (
  echo npx was not found. Reinstall Node.js from https://nodejs.org ^(it includes npx^).
  pause
  exit /b 1
)

rem Secrets file: created once from the template; the app fills in the keys itself.
if not exist .env (
  if exist .env.example copy /y .env.example .env >nul
)

rem Optional QR-image package. The app still works without it.
if not exist node_modules (
  echo Installing optional dependencies...
  call npm install --no-audit --no-fund
)

echo.
echo Starting DigiCN WACP: Dashboard, Webhook and Server ^(OpenWA^)
echo Ports are set in config.json / Dashboard Settings. Close this window to stop everything.
echo The first start downloads OpenWA, which can take a few minutes.
echo.
set DIGICN_OPEN_BROWSER=1
node app.js
echo.
echo DigiCN WACP has stopped.
pause
