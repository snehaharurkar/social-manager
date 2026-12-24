@echo off
setlocal EnableExtensions EnableDelayedExpansion

set "PROJECT_DIR=%~dp0"
if "%PROJECT_DIR:~-1%"=="\" set "PROJECT_DIR=%PROJECT_DIR:~0,-1%"
cd /d "%PROJECT_DIR%" || goto :cd_fail

set "NO_PAUSE=0"
for %%A in (%*) do (
    if /i "%%~A"=="--no-pause" set "NO_PAUSE=1"
)

echo ========================================================
echo   SocialManager - Starting Application
echo ========================================================
echo.

REM --- 1. Verify setup has been completed ---
if not exist ".env" (
    echo [ERROR] .env file was not found.
    echo         Please run setup.bat first to initialize SocialManager.
    goto :fail
)
if not exist "node_modules" (
    echo [ERROR] Root node_modules folder was not found.
    echo         Please run setup.bat first to install dependencies.
    goto :fail
)
if not exist "client\dist\index.html" (
    echo [ERROR] Frontend build client\dist\index.html was not found.
    echo         Please run setup.bat first to build the frontend.
    goto :fail
)

where node >nul 2>&1
if errorlevel 1 (
    echo [ERROR] Node.js is not installed or not in PATH.
    goto :fail
)

REM --- Read PORT, NODE_ENV and PostgreSQL hints from .env ---
set "APP_PORT=5000"
set "DB_PORT=5432"
set "DOCKER_PG_PORT=5433"
set "ENV_NODE_ENV="
set "SM_ENV_FILE=%PROJECT_DIR%\.env"
for /f "usebackq tokens=1,2,3,4 delims=|" %%A in (`powershell -NoProfile -ExecutionPolicy Bypass -Command "$appPort='5000'; $dbPort='5432'; $dockerPort='5433'; $nodeEnv=''; try { foreach($l in [System.IO.File]::ReadAllLines($env:SM_ENV_FILE)){ if($l -match '^\s*PORT\s*=\s*(\d+)\s*$'){ $appPort=$Matches[1] }; if($l -match '^\s*POSTGRES_PORT\s*=\s*(\d+)\s*$'){ $dockerPort=$Matches[1] }; if($l -match '^\s*PGPORT\s*=\s*(\d+)\s*$'){ $dbPort=$Matches[1] }; if($l -match '^\s*DATABASE_URL\s*=.*:(\d+)(/|\?|$)'){ $dbPort=$Matches[1] }; if($l -match '^\s*NODE_ENV\s*=\s*([A-Za-z0-9_-]+)\s*$'){ $nodeEnv=$Matches[1] } } } catch {}; ('{0}|{1}|{2}|{3}' -f $appPort,$dbPort,$dockerPort,$nodeEnv)"`) do (
    set "APP_PORT=%%A"
    set "DB_PORT=%%B"
    set "DOCKER_PG_PORT=%%C"
    set "ENV_NODE_ENV=%%D"
)
set "SM_ENV_FILE="
if "!ENV_NODE_ENV!"=="" if not defined NODE_ENV set "NODE_ENV=development"

REM --- 2. Check PostgreSQL connectivity directly first (Docker is optional) ---
echo Checking PostgreSQL connection...
node "%PROJECT_DIR%\server\scripts\verifyPostgresConnection.js" >nul 2>&1
if not errorlevel 1 goto :pg_healthy

REM --- PostgreSQL is not reachable yet: start the local portable PostgreSQL if this PC has one ---
if "!DB_PORT!"=="5432" (
    powershell -NoProfile -ExecutionPolicy Bypass -File "%PROJECT_DIR%\server\scripts\startLocalPostgres.ps1" -Port 5432
    node "%PROJECT_DIR%\server\scripts\verifyPostgresConnection.js" >nul 2>&1
    if not errorlevel 1 goto :pg_healthy
)

REM --- Still not reachable: start Docker PostgreSQL only if applicable ---
set "DOCKER_RUNNING=0"
where docker >nul 2>&1
if not errorlevel 1 (
    docker info >nul 2>&1
    if not errorlevel 1 set "DOCKER_RUNNING=1"
)

if "!DOCKER_RUNNING!"=="1" if "!DB_PORT!"=="!DOCKER_PG_PORT!" goto :try_start_docker_pg
if "!DOCKER_RUNNING!"=="1" (
    docker inspect socialmanager-postgres >nul 2>&1
    if not errorlevel 1 if "!DB_PORT!" NEQ "5432" goto :try_start_docker_pg
)

echo [ERROR] PostgreSQL is not reachable ^(configured port: !DB_PORT!^).
node "%PROJECT_DIR%\server\scripts\verifyPostgresConnection.js"
echo.
echo         Troubleshooting:
echo         - If using a local PostgreSQL server, open Windows Services ^(services.msc^) and start PostgreSQL.
echo         - If using Docker PostgreSQL, open Docker Desktop and wait until "Engine running".
echo         - Check DATABASE_URL in .env if your database credentials changed.
goto :fail

:try_start_docker_pg
echo PostgreSQL is not running yet. Starting Docker PostgreSQL container...
docker compose up -d postgres
if errorlevel 1 (
    echo [ERROR] Failed to start Docker PostgreSQL container.
    goto :fail
)
for /L %%I in (1,1,30) do (
    set "PG_HEALTH="
    for /f "delims=" %%S in ('docker inspect -f "{{.State.Health.Status}}" socialmanager-postgres 2^>nul') do set "PG_HEALTH=%%S"
    if /i "!PG_HEALTH!"=="healthy" goto :verify_pg_after_docker
    if /i "!PG_HEALTH!"=="unhealthy" goto :pg_unhealthy
    powershell -NoProfile -Command "Start-Sleep -Seconds 2" >nul 2>&1
)

echo [ERROR] Docker PostgreSQL did not become healthy in time.
docker compose logs --tail=20 postgres
goto :fail

:pg_unhealthy
echo [ERROR] Docker PostgreSQL container is unhealthy.
docker compose logs --tail=20 postgres
goto :fail

:verify_pg_after_docker
node "%PROJECT_DIR%\server\scripts\verifyPostgresConnection.js" >nul 2>&1
if errorlevel 1 (
    echo [ERROR] Docker PostgreSQL started, but connection using .env failed.
    node "%PROJECT_DIR%\server\scripts\verifyPostgresConnection.js"
    goto :fail
)

:pg_healthy
echo [OK] PostgreSQL is healthy and reachable.

REM --- 3. Check for already-running backend / worker to avoid duplicates ---
set "BACKEND_RUNNING=0"
set "WORKER_RUNNING=0"
set "PORT_CONFLICT=0"

for /f "usebackq tokens=1,2,3 delims=|" %%A in (`powershell -NoProfile -ExecutionPolicy Bypass -Command "$port=[int]$env:APP_PORT; $b=0; $w=0; $portBusy=0; try { $procs=Get-CimInstance Win32_Process -Filter 'Name=''node.exe''' -ErrorAction Stop; foreach($p in $procs){ if($p.CommandLine -match 'server[\\/]index\.js'){ $b=1 }; if($p.CommandLine -match 'server[\\/]worker\.js'){ $w=1 } } } catch {}; try { $listeners=[System.Net.NetworkInformation.IPGlobalProperties]::GetIPGlobalProperties().GetActiveTcpListeners(); foreach($ep in $listeners){ if($ep.Port -eq $port){ $portBusy=1; break } } } catch {}; ('{0}|{1}|{2}' -f $b,$w,$portBusy)"`) do (
    set "BACKEND_RUNNING=%%A"
    set "WORKER_RUNNING=%%B"
    set "PORT_CONFLICT=%%C"
)

if "!BACKEND_RUNNING!"=="0" if "!PORT_CONFLICT!"=="1" (
    echo [ERROR] Port !APP_PORT! is already in use by another application.
    echo         Close the process using port !APP_PORT! or change PORT in .env, then run start.bat again.
    goto :fail
)

REM --- 4. Start backend and worker in separate visible terminal windows ---
if "!BACKEND_RUNNING!"=="1" (
    echo [INFO] SocialManager Backend is already running. Skipping duplicate start.
) else (
    echo Starting SocialManager Backend - npm start...
    start "SocialManager Backend" /D "%PROJECT_DIR%" cmd /k "npm start"
)

if "!WORKER_RUNNING!"=="1" (
    echo [INFO] SocialManager Worker is already running. Skipping duplicate start.
) else (
    echo Starting SocialManager Worker - npm run worker...
    start "SocialManager Worker" /D "%PROJECT_DIR%" cmd /k "npm run worker"
)

REM --- 5. Wait briefly for backend HTTP server to respond ---
echo Waiting for http://localhost:!APP_PORT!/api/health ...
set "APP_UP=0"
for /L %%I in (1,1,15) do (
    powershell -NoProfile -Command "try { $r=Invoke-WebRequest -UseBasicParsing -Uri ('http://127.0.0.1:' + $env:APP_PORT + '/api/health') -TimeoutSec 2; if($r.StatusCode -eq 200){ exit 0 } else { exit 1 } } catch { exit 1 }" >nul 2>&1
    if not errorlevel 1 (
        set "APP_UP=1"
        goto :app_ready
    )
    powershell -NoProfile -Command "Start-Sleep -Seconds 2" >nul 2>&1
)

:app_ready
if "!APP_UP!"=="1" (
    echo [OK] SocialManager Backend is online.
) else (
    echo [WARN] Backend is still starting up. Check the "SocialManager Backend" window if it does not load.
)

REM --- 6. Open browser ---
echo Opening http://localhost:!APP_PORT! in your default browser...
start "" "http://localhost:!APP_PORT!"

echo.
echo ========================================================
echo   SocialManager is Running
echo ========================================================
echo   App URL:  http://localhost:!APP_PORT!
echo   Logs:     Check the "SocialManager Backend" and "SocialManager Worker" windows
echo   Stop:     Run stop.bat to stop the backend and worker cleanly
echo.
exit /b 0

:cd_fail
echo [ERROR] Could not open project directory: "%PROJECT_DIR%"

:fail
echo.
echo ========================================================
echo   Could Not Start SocialManager
echo ========================================================
if not defined CI if "!NO_PAUSE!" NEQ "1" pause
exit /b 1
