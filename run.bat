@echo off
cd /d "%~dp0"
REM Launch the NIM <-> Claude bridge + Claude Code in one command.
REM First run: triggers interactive setup wizard.
REM Pass --setup to force the wizard again.
node src\launch.js %*
if errorlevel 1 pause
