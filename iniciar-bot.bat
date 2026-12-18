@echo off
rem Abre el bot de stickers en su propia ventana y lo reinicia solo si se cae.
rem Para detenerlo: cierra esta ventana o presiona Ctrl+C.
chcp 65001 >nul
title Bot de stickers con audio
cd /d "%~dp0"

if not exist node_modules (
  echo Instalando dependencias por primera vez...
  call npm install
)

:loop
node src\index.js %*
set CODIGO=%ERRORLEVEL%
rem 0 = lo detuviste tu, 3 = error que no se arregla reiniciando (ver el mensaje de arriba)
if "%CODIGO%"=="0" goto fin
if "%CODIGO%"=="3" goto fin
echo.
echo El bot se cerro (codigo %CODIGO%). Lo vuelvo a abrir en 10 segundos...
echo Para detenerlo, cierra esta ventana.
timeout /t 10 /nobreak >nul
goto loop

:fin
echo.
echo El bot se detuvo. El registro completo esta en datos\bot.log
pause
