@echo off
chcp 65001 >nul
title WhatsApp AI Bot
cd /d "%~dp0"
if not exist node_modules (
  echo Gerekli paketler kuruluyor...
  call npm install --omit=dev --no-fund --no-audit
)
start "" http://localhost:3400
echo Bot calisiyor. Kapatmak icin bu pencereyi kapat.
:calistir
node src/index.js
rem 75 = guncelleme kuruldu, yeniden baslat
if %errorlevel%==75 goto calistir
pause
