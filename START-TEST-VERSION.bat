@echo off
title SUPREME SCS ERP - TEST VERSION
cd /d "%~dp0"
echo.
echo  ===============================================
echo   SUPREME SCS ERP - TEST VERSION (sample data)
echo  ===============================================
echo.
where node >/dev/null 2>nul
if errorlevel 1 (
  echo  Node.js is not installed.
  echo  Download the LTS version from https://nodejs.org , install it, then run this file again.
  start "" https://nodejs.org
  pause
  exit /b
)
for /f "tokens=*" %%v in ('node -v') do set NODEVER=%%v
echo  Node.js version: %NODEVER%
if not exist package.json (
  echo  ERROR: package.json not found. Run this file from inside the supreme-erp folder.
  pause
  exit /b
)
set NEEDINSTALL=0
if not exist node_modules\express\package.json set NEEDINSTALL=1
if not exist node_modules\better-sqlite3\package.json set NEEDINSTALL=1
if not exist node_modules\exceljs\package.json set NEEDINSTALL=1
if not exist node_modules\archiver\package.json set NEEDINSTALL=1
if not exist node_modules\leaflet\package.json set NEEDINSTALL=1
if "%NEEDINSTALL%"=="1" (
  echo  Installing components, this takes 1-3 minutes...
  call npm install --omit=dev
  if errorlevel 1 goto installfail
)
node -e "require('express');new (require('better-sqlite3'))(':memory:')" 2>nul
if errorlevel 1 goto installfail
set "DATA_DIR=%~dp0test-data"
set PORT=3000
set SESSION_SECRET=test-only-secret
if not exist "%DATA_DIR%\erp.db" (
  echo  Creating sample bookings, trips, bills and payments...
  node scripts\make-test-data.js
)
echo.
echo  Opening http://localhost:3000 in your browser.
echo  Login: admin / admin123   (also ops.del, ops.mum, accounts / demo123)
echo  Keep this window open while testing. Close it to stop the ERP.
echo.
start "" http://localhost:3000
node src\server.js
pause
exit /b

:installfail
echo.
echo  ------------------------------------------------------------------
echo  Components could not be installed or loaded.
echo  1. Check your internet connection.
echo  2. Use Node.js 22 or 24 LTS from https://nodejs.org (you have %NODEVER%).
echo     Very new "Current" versions may not have ready-made database files.
echo  3. Delete the node_modules folder and run this file again.
echo  Send the messages shown above to support if it still fails.
echo  ------------------------------------------------------------------
pause
