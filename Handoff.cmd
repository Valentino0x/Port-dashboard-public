@echo off
rem Hand the dashboard off to another computer: stops it here, writes one
rem encrypted transfer file to your transfer folder, and locks this computer.
rem See MIGRATION.md.
cd /d "%~dp0"
title Hand off the dashboard
call npm run handoff -- %*
echo.
pause
