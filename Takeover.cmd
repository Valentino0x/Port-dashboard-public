@echo off
rem Take the dashboard over on this computer from the newest transfer file in
rem your transfer folder, then start it. See MIGRATION.md.
cd /d "%~dp0"
title Take over the dashboard
call npm run takeover -- %*
echo.
pause
