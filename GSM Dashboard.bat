@echo off
setlocal
title GSM Dashboard
cd /d "%~dp0"

where node >nul 2>nul
if errorlevel 1 goto :nonode

node scripts\launch.mjs
if errorlevel 1 pause
exit /b 0

:nonode
echo.
echo Node.js was not found.
echo Install Node.js 24 or newer from https://nodejs.org/ and run this file again.
echo.
pause
exit /b 1
