@echo off
setlocal EnableExtensions

set "PROJECT_DIR=%~dp0"
if "%PROJECT_DIR:~-1%"=="\" set "PROJECT_DIR=%PROJECT_DIR:~0,-1%"
cd /d "%PROJECT_DIR%" || (
    echo [ERROR] Could not open project directory: "%PROJECT_DIR%"
    goto :fail
)

echo ========================================================
echo   SocialManager - Stopping Backend and Worker
echo ========================================================
echo.

powershell -NoProfile -ExecutionPolicy Bypass -File "%PROJECT_DIR%\server\scripts\stopSocialManager.ps1"

if errorlevel 1 (
    echo [ERROR] Encountered an error while stopping SocialManager processes.
    goto :fail
)

echo.
echo [OK] SocialManager backend and worker are stopped.
echo      PostgreSQL database/volumes, uploads, and .env were preserved.
echo      Run start.bat anytime to start the application again.
echo.
exit /b 0

:fail
echo.
if not defined CI if /i not "%~1"=="--no-pause" pause
exit /b 1
