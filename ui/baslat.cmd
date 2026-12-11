@echo off
rem OtonomSistem servislerini (Docker) baslatir ve arayuzu tarayicida acar.
rem Arayuz Docker icindeki "ui" servisidir; ayrica node sunucusu ACILMAZ (3000 portu cakisir, worker da kalkmaz).
cd /d "%~dp0.."
docker compose up -d
if errorlevel 1 (echo. & echo Servisler baslatilamadi. Docker Desktop acik mi? & pause & exit /b 1)
start "" http://127.0.0.1:3000
