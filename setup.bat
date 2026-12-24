@echo off
setlocal EnableExtensions EnableDelayedExpansion

set "PROJECT_DIR=%~dp0"
if "%PROJECT_DIR:~-1%"=="\" set "PROJECT_DIR=%PROJECT_DIR:~0,-1%"
cd /d "%PROJECT_DIR%" || goto :cd_fail

set "NO_PAUSE=0"
set "REQ_MODE="
for %%A in (%*) do (
    if /i "%%~A"=="--no-pause" set "NO_PAUSE=1"
    if /i "%%~A"=="--docker" set "REQ_MODE=docker"
    if /i "%%~A"=="--existing-pg" set "REQ_MODE=existing"
)

echo ========================================================
echo   SocialManager - Windows Setup
echo ========================================================
echo Project folder: "%PROJECT_DIR%"
echo.

REM --- 1. Check Git (required) ---
where git >nul 2>&1
if errorlevel 1 (
    echo [ERROR] Git is not installed or not in PATH.
    echo         Download Git for Windows: https://git-scm.com/download/win
    goto :fail
)
for /f "delims=" %%V in ('git --version') do set "GIT_VER=%%V"
echo [OK] !GIT_VER!

REM --- 2. Check Node.js >= 22.5 (required) ---
where node >nul 2>&1
if errorlevel 1 (
    echo [ERROR] Node.js is not installed or not in PATH.
    echo         Download Node.js 22.5 or newer: https://nodejs.org/
    goto :fail
)
for /f "delims=" %%V in ('node -v') do set "NODE_VER=%%V"
node -e "const [maj,min]=process.versions.node.split('.').map(Number); process.exit((maj>22 || (maj===22 && min>=5)) ? 0 : 1)"
if errorlevel 1 (
    echo [ERROR] Node.js !NODE_VER! is too old. SocialManager requires Node.js ^>= 22.5.
    echo         Download a newer release from: https://nodejs.org/
    goto :fail
)
echo [OK] Node.js !NODE_VER!

where npm >nul 2>&1
if errorlevel 1 (
    echo [ERROR] npm was not found in PATH. Reinstall Node.js from https://nodejs.org/
    goto :fail
)

REM --- 3. Check Docker Desktop (optional) ---
set "DOCKER_AVAILABLE=0"
set "DOCKER_RUNNING=0"
where docker >nul 2>&1
if not errorlevel 1 (
    docker compose version >nul 2>&1
    if not errorlevel 1 (
        set "DOCKER_AVAILABLE=1"
        for /f "delims=" %%V in ('docker --version') do set "DOCKER_VER=%%V"
        docker info >nul 2>&1
        if not errorlevel 1 (
            set "DOCKER_RUNNING=1"
            echo [OK] !DOCKER_VER! ^(Engine running - optional^)
        ) else (
            echo [INFO] !DOCKER_VER! detected, but Docker Engine is not running ^(Docker is optional^).
        )
    )
) else (
    echo [INFO] Docker Desktop not found ^(optional - you can use an existing PostgreSQL server^).
)
echo.

REM --- 4. Install root npm dependencies early so pg client is available for DB validation ---
echo Installing backend/root npm dependencies...
call npm install
if errorlevel 1 (
    echo [ERROR] "npm install" failed. Check your internet connection and Node.js setup.
    goto :fail
)
echo [OK] Root dependencies installed.
echo.

REM --- 5. Configure .env and PostgreSQL (Docker or Existing PostgreSQL) ---
set "DB_MODE="
if exist ".env" goto :existing_env_flow

if /i "!REQ_MODE!"=="docker" (
    if "!DOCKER_RUNNING!" NEQ "1" (
        echo [ERROR] --docker was specified, but Docker Engine is not running.
        goto :fail
    )
    set "DB_MODE=docker"
    goto :fresh_env_mode_selected
)
if /i "!REQ_MODE!"=="existing" (
    set "DB_MODE=existing"
    goto :fresh_env_mode_selected
)

if "!DOCKER_RUNNING!"=="1" (
    echo Choose how you want to run PostgreSQL:
    echo   [1] Docker PostgreSQL ^(container on 127.0.0.1:5433^) [Default]
    echo   [2] Existing PostgreSQL server ^(local Windows install or remote server^)
    echo.
    set "USER_CHOICE="
    set /p "USER_CHOICE=Select option [1/2, default 1]: "
    if "!USER_CHOICE!"=="2" (
        set "DB_MODE=existing"
    ) else (
        set "DB_MODE=docker"
    )
) else (
    set "DB_MODE=existing"
)

:fresh_env_mode_selected
if /i "!DB_MODE!"=="docker" goto :setup_docker_fresh

REM --- Fresh Existing PostgreSQL Setup ---
if "!DOCKER_RUNNING!"=="1" (
    powershell -NoProfile -ExecutionPolicy Bypass -File "%PROJECT_DIR%\server\scripts\setupExistingPostgres.ps1" -ProjectDir "%PROJECT_DIR%"
) else (
    powershell -NoProfile -ExecutionPolicy Bypass -File "%PROJECT_DIR%\server\scripts\setupExistingPostgres.ps1" -ProjectDir "%PROJECT_DIR%" -ForcePromptIfNoLocal
)
set "PS_EXIT=%ERRORLEVEL%"
if "!PS_EXIT!"=="2" goto :aborted
if "!PS_EXIT!" NEQ "0" goto :fail
goto :pg_verified

:setup_docker_fresh
if not exist ".env.example" (
    echo [ERROR] .env.example was not found in "%PROJECT_DIR%".
    goto :fail
)
echo Creating .env from .env.example for Docker PostgreSQL on port 5433...
set "SM_ENV_EXAMPLE=%PROJECT_DIR%\.env.example"
set "SM_ENV_FILE=%PROJECT_DIR%\.env"
powershell -NoProfile -ExecutionPolicy Bypass -Command "$ErrorActionPreference='Stop'; function New-HexSecret([int]$b){ $buf=New-Object byte[] $b; $rng=[System.Security.Cryptography.RandomNumberGenerator]::Create(); try{ $rng.GetBytes($buf) } finally { $rng.Dispose() }; return ([System.BitConverter]::ToString($buf) -replace '-','').ToLowerInvariant() }; $masterKey=New-HexSecret 32; $jwtSecret=New-HexSecret 32; $oauthSecret=New-HexSecret 32; $pgPass=New-HexSecret 24; $lines=[System.IO.File]::ReadAllLines($env:SM_ENV_EXAMPLE); $pgUser='socialmanager'; $pgDb='socialmanager'; $pgPort='5433'; foreach($l in $lines){ if($l -match '^POSTGRES_USER=(.+)$'){ $pgUser=$Matches[1].Trim() } elseif($l -match '^POSTGRES_DB=(.+)$'){ $pgDb=$Matches[1].Trim() } elseif($l -match '^POSTGRES_PORT=(.+)$'){ $pgPort=$Matches[1].Trim() } }; $dbUrl='postgresql://' + [uri]::EscapeDataString($pgUser) + ':' + [uri]::EscapeDataString($pgPass) + '@127.0.0.1:' + $pgPort + '/' + $pgDb; $out=foreach($l in $lines){ if($l -match '^POSTGRES_PASSWORD='){ 'POSTGRES_PASSWORD=' + $pgPass } elseif($l -match '^DATABASE_URL='){ 'DATABASE_URL=' + $dbUrl } elseif($l -match '^SOCIALMANAGER_MASTER_KEY='){ 'SOCIALMANAGER_MASTER_KEY=' + $masterKey } elseif($l -match '^AUTH_JWT_SECRET='){ 'AUTH_JWT_SECRET=' + $jwtSecret } elseif($l -match '^OAUTH_STATE_SECRET='){ 'OAUTH_STATE_SECRET=' + $oauthSecret } else { $l } }; $nl=[Environment]::NewLine; [System.IO.File]::WriteAllText($env:SM_ENV_FILE, (($out -join $nl) + $nl), (New-Object System.Text.UTF8Encoding($false)))"
if errorlevel 1 (
    set "SM_ENV_EXAMPLE="
    set "SM_ENV_FILE="
    echo [ERROR] Failed to generate .env file.
    goto :fail
)
set "SM_ENV_EXAMPLE="
set "SM_ENV_FILE="
if not exist ".env" (
    echo [ERROR] .env file was not created.
    goto :fail
)
echo [OK] Created .env for Docker PostgreSQL on 127.0.0.1:5433.
goto :start_docker_postgres

:existing_env_flow
echo [OK] Existing .env found. Keeping your existing configuration untouched.
set "DOCKER_PG_PORT=5433"
set "USES_5432=0"
set "DB_PORT_IN_ENV=5432"
set "SM_ENV_FILE=%PROJECT_DIR%\.env"
for /f "usebackq tokens=1,2,3 delims=|" %%A in (`powershell -NoProfile -ExecutionPolicy Bypass -Command "$dockerPort='5433'; $uses5432=0; $dbPort='5432'; foreach($l in [System.IO.File]::ReadAllLines($env:SM_ENV_FILE)){ if($l -match '^\s*POSTGRES_PORT\s*=\s*(\d+)\s*$'){ $dockerPort=$Matches[1] }; if($l -match '^\s*PGPORT\s*=\s*(\d+)\s*$'){ $dbPort=$Matches[1]; if($dbPort -eq '5432'){ $uses5432=1 } }; if($l -match '^\s*DATABASE_URL\s*=.*:(\d+)(/|\?|$)'){ $dbPort=$Matches[1]; if($dbPort -eq '5432'){ $uses5432=1 } } }; ('{0}|{1}|{2}' -f $dockerPort,$uses5432,$dbPort)"`) do (
    set "DOCKER_PG_PORT=%%A"
    set "USES_5432=%%B"
    set "DB_PORT_IN_ENV=%%C"
)
set "SM_ENV_FILE="

if "!USES_5432!"=="1" (
    echo [INFO] Your existing .env points to PostgreSQL on port 5432.
    echo        setup.bat will NOT modify .env and will use your existing PostgreSQL instance.
)

echo Validating PostgreSQL connection from .env...
node "%PROJECT_DIR%\server\scripts\verifyPostgresConnection.js" >nul 2>&1
if not errorlevel 1 (
    echo [OK] Verified existing PostgreSQL connection.
    goto :pg_verified
)

REM --- Not reachable yet: start the local portable PostgreSQL if this PC has one (same as start.bat) ---
if "!DB_PORT_IN_ENV!"=="5432" (
    powershell -NoProfile -ExecutionPolicy Bypass -File "%PROJECT_DIR%\server\scripts\startLocalPostgres.ps1" -Port 5432
    node "%PROJECT_DIR%\server\scripts\verifyPostgresConnection.js" >nul 2>&1
    if not errorlevel 1 (
        echo [OK] Verified existing PostgreSQL connection.
        goto :pg_verified
    )
)

REM --- Existing .env failed initial connection check: only try Docker if .env points to Docker port and Docker is running ---
if "!USES_5432!"=="1" (
    echo [ERROR] Could not connect to your existing PostgreSQL server on port 5432.
    node "%PROJECT_DIR%\server\scripts\verifyPostgresConnection.js"
    echo.
    echo         Troubleshooting:
    echo         - Open Windows Services ^(services.msc^) and ensure your PostgreSQL service is Running.
    echo         - Verify DATABASE_URL / credentials in .env match your PostgreSQL instance.
    goto :fail
)

if "!DOCKER_RUNNING!"=="1" goto :start_docker_postgres

echo [ERROR] Could not connect to PostgreSQL configured in .env ^(port !DB_PORT_IN_ENV!^).
node "%PROJECT_DIR%\server\scripts\verifyPostgresConnection.js"
echo.
echo         Troubleshooting:
echo         - If using Docker PostgreSQL, start Docker Desktop and re-run setup.bat.
echo         - If using an external PostgreSQL server, ensure it is running and reachable.
goto :fail

:start_docker_postgres
if not defined DOCKER_PG_PORT set "DOCKER_PG_PORT=5433"
echo Starting Docker PostgreSQL container ^(host port !DOCKER_PG_PORT! -^> container port 5432^)...
docker compose up -d postgres
if errorlevel 1 (
    echo [ERROR] Failed to start PostgreSQL with "docker compose up -d postgres".
    echo         Troubleshooting:
    echo         - Check if another service is already using host port !DOCKER_PG_PORT!.
    echo         - Ensure Docker Desktop is running normally and try again.
    goto :fail
)

echo Waiting for PostgreSQL to become healthy...
set "PG_READY=0"
for /L %%I in (1,1,30) do (
    set "PG_HEALTH="
    for /f "delims=" %%S in ('docker inspect -f "{{.State.Health.Status}}" socialmanager-postgres 2^>nul') do set "PG_HEALTH=%%S"
    if /i "!PG_HEALTH!"=="healthy" (
        set "PG_READY=1"
        goto :docker_pg_ready
    )
    if /i "!PG_HEALTH!"=="unhealthy" goto :docker_pg_unhealthy
    powershell -NoProfile -Command "Start-Sleep -Seconds 2" >nul 2>&1
)

:docker_pg_unhealthy
echo [ERROR] PostgreSQL container reported unhealthy or timed out.
docker compose logs --tail=30 postgres
goto :fail

:docker_pg_ready
if "!PG_READY!" NEQ "1" goto :docker_pg_unhealthy
echo [OK] Docker PostgreSQL container is healthy.

echo Verifying PostgreSQL database connection...
node "%PROJECT_DIR%\server\scripts\verifyPostgresConnection.js"
if errorlevel 1 (
    echo [ERROR] Docker PostgreSQL is running, but connection with .env failed.
    echo         Check that DATABASE_URL in .env matches POSTGRES_USER, POSTGRES_PASSWORD, and POSTGRES_PORT.
    goto :fail
)

:pg_verified
echo [OK] PostgreSQL connection verified.
echo.

REM --- 6. Install frontend dependencies ---
echo Installing frontend dependencies...
call npm --prefix client install --include=dev
if errorlevel 1 (
    echo [ERROR] "npm --prefix client install --include=dev" failed.
    goto :fail
)
echo [OK] Frontend dependencies installed.
echo.

REM --- 7. Run database migrations ---
echo Running database migrations...
call npm run db:migrate
if errorlevel 1 (
    echo [ERROR] "npm run db:migrate" failed.
    echo         Check your PostgreSQL permissions and DATABASE_URL in .env.
    goto :fail
)
echo [OK] Database migrations applied.
echo.

REM --- 8. Build frontend ---
echo Building frontend production bundle...
call npm run build
if errorlevel 1 (
    echo [ERROR] "npm run build" failed.
    goto :fail
)
echo [OK] Frontend built successfully.
echo.

echo ========================================================
echo   Setup Complete!
echo ========================================================
echo Next steps:
echo   1. Run start.bat ^(or double-click start.bat^) to launch SocialManager.
echo   2. Open http://localhost:5000 in your browser.
echo   3. Create your Administrator account on the first-run setup screen.
echo.
if not defined CI if "!NO_PAUSE!" NEQ "1" pause
exit /b 0

:aborted
echo.
echo Setup paused because neither Docker Desktop nor a PostgreSQL server was configured.
echo Once you install Docker Desktop or PostgreSQL, run setup.bat again.
echo.
if not defined CI if "!NO_PAUSE!" NEQ "1" pause
exit /b 1

:cd_fail
echo [ERROR] Could not open project directory: "%PROJECT_DIR%"

:fail
echo.
echo ========================================================
echo   Setup Failed
echo ========================================================
echo Fix the error above, then run setup.bat again.
echo Your existing .env and PostgreSQL data have NOT been deleted.
echo.
if not defined CI if "!NO_PAUSE!" NEQ "1" pause
exit /b 1
