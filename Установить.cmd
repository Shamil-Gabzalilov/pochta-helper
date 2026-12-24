@echo off
chcp 65001 >nul
setlocal
pushd "%~dp0" || exit /b 1
node -e "process.exit(Number(process.versions.node.split('.')[0]) >= 22 ? 0 : 1)" 2>nul
if errorlevel 1 (
  echo Установите Node.js версии 22 или новее с npm с https://nodejs.org/
  goto failed
)
node "%~dp0license.cjs"
if errorlevel 1 goto failed
echo Установка зависимостей...
call npm.cmd ci --ignore-scripts --no-audit --no-fund
if errorlevel 1 (
  echo Проверьте подключение к интернету и наличие npm. Повторите установку.
  goto failed
)
node -e "require('playwright-core').chromium.launch({channel:'chrome'}).then(browser=>browser.close()).catch(()=>process.exit(1))"
if errorlevel 1 (
  echo Не удалось запустить Google Chrome. Проверьте его установку и повторите запуск.
  goto failed
)
echo Готово. Запустите «Настроить письма.cmd» или «Скачать отчёт.cmd».
popd
if /i not "%~1"=="--no-pause" pause
exit /b 0
:failed
popd
if /i not "%~1"=="--no-pause" pause
exit /b 1
