@echo off
rem WhatsApp koprusunu baslatir. Ilk seferde QR kodu cikar: telefonda WhatsApp > Ayarlar > Bagli cihazlar > Cihaz bagla.
rem Durdurmak icin bu pencereyi kapatin ya da Ctrl+C.
cd /d "%~dp0"
node bridge.mjs
pause
