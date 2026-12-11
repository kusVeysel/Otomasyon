@echo off
rem Bilgisayar acilinca: Docker hazir olunca TUM OtonomSistem servislerini (worker ve arayuz dahil) kaldirir.
rem Baslangic klasorundeki "OtonomSistem" kisayolu bunu calistirir. Gunluk: %TEMP%\otonomsistem-baslat.log
cd /d "%~dp0.."
set LOG=%TEMP%\otonomsistem-baslat.log
echo ==== %DATE% %TIME% >> "%LOG%"
set /a n=0
:bekle
docker info >nul 2>&1 && goto hazir
set /a n+=1
if %n% geq 120 (echo Docker 10 dk icinde hazir olmadi >> "%LOG%" & exit /b 1)
timeout /t 5 /nobreak >nul
goto bekle
:hazir
set /a d=0
:dene
docker compose up -d >> "%LOG%" 2>&1 && (echo tamam >> "%LOG%" & exit /b 0)
set /a d+=1
if %d% geq 5 (echo compose up 5 denemede basarisiz >> "%LOG%" & exit /b 1)
timeout /t 20 /nobreak >nul
goto dene
