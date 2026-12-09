@echo off
rem OtonomSistem arayuzunu baslatir ve tarayicida acar. Kapatmak icin bu pencereyi kapatin.
cd /d "%~dp0.."
start "" http://127.0.0.1:3000
node ui\server.mjs
pause
