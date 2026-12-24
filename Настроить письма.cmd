@echo off
chcp 65001 >nul
node "%~dp0letter.cjs" --setup
pause
