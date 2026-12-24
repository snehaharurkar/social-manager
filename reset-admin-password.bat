@echo off
REM Reset the SocialManager admin password from this PC (use this if you forgot it).
cd /d "%~dp0"
node server\scripts\resetAdminPassword.js %*
echo.
pause
