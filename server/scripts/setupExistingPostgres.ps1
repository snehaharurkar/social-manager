param(
  [Parameter(Mandatory = $true)]
  [string]$ProjectDir,
  [switch]$ForcePromptIfNoLocal
)

$ErrorActionPreference = 'Stop'

$envExamplePath = Join-Path $ProjectDir '.env.example'
$envFilePath = Join-Path $ProjectDir '.env'
$verifyScript = Join-Path $ProjectDir 'server\scripts\verifyPostgresConnection.js'

if (Test-Path -LiteralPath $envFilePath) {
  Write-Host '[OK] Existing .env found. Keeping your existing configuration untouched.'
  exit 0
}

if (-not (Test-Path -LiteralPath $envExamplePath)) {
  Write-Host "[ERROR] .env.example was not found at $envExamplePath"
  exit 1
}

function Test-TcpPort {
  param([string]$TargetHost, [int]$Port, [int]$TimeoutMs = 500)
  try {
    $client = New-Object System.Net.Sockets.TcpClient
    $iar = $client.BeginConnect($TargetHost, $Port, $null, $null)
    $ok = $iar.AsyncWaitHandle.WaitOne($TimeoutMs, $false)
    if ($ok -and $client.Connected) {
      $client.EndConnect($iar)
      $client.Close()
      return $true
    }
    $client.Close()
  } catch {}
  return $false
}

function Find-LocalPostgres {
  $services = @()
  try {
    $services = @(Get-Service -Name '*postgres*' -ErrorAction SilentlyContinue)
  } catch {}

  $psqlPaths = @()
  $cmdPsql = Get-Command psql -ErrorAction SilentlyContinue
  if ($cmdPsql -and $cmdPsql.Source) {
    $psqlPaths += $cmdPsql.Source
  }
  foreach ($glob in @(
    'C:\Program Files\PostgreSQL\*\bin\psql.exe',
    'C:\Program Files (x86)\PostgreSQL\*\bin\psql.exe',
    (Join-Path $env:LOCALAPPDATA 'postgres-portable\pgsql\bin\psql.exe')
  )) {
    $found = Get-ChildItem -Path $glob -ErrorAction SilentlyContinue
    if ($found) {
      $psqlPaths += $found.FullName
    }
  }
  $psqlPaths = @($psqlPaths | Select-Object -Unique)

  $listening5432 = Test-TcpPort -TargetHost '127.0.0.1' -Port 5432
  return @{
    Services = $services
    PsqlPaths = $psqlPaths
    Listening5432 = $listening5432
    Detected = ($services.Count -gt 0 -or $psqlPaths.Count -gt 0 -or $listening5432)
  }
}

function New-HexSecret {
  param([int]$Bytes)
  $buf = New-Object byte[] $Bytes
  $rng = [System.Security.Cryptography.RandomNumberGenerator]::Create()
  try {
    $rng.GetBytes($buf)
  } finally {
    $rng.Dispose()
  }
  return ([System.BitConverter]::ToString($buf) -replace '-', '').ToLowerInvariant()
}

function Read-PlainPassword {
  param([string]$PromptText)
  $sec = Read-Host -Prompt $PromptText -AsSecureString
  $bstr = [System.Runtime.InteropServices.Marshal]::SecureStringToBSTR($sec)
  try {
    return [System.Runtime.InteropServices.Marshal]::PtrToStringBSTR($bstr)
  } finally {
    if ($bstr -ne [IntPtr]::Zero) {
      [System.Runtime.InteropServices.Marshal]::ZeroFreeBSTR($bstr)
    }
  }
}

function Invoke-VerifyPg {
  param(
    [string]$PgHost,
    [string]$PgPort,
    [string]$PgDatabase,
    [string]$PgUser,
    [string]$PgPassword,
    [bool]$UseSsl,
    [bool]$CreateDbIfMissing = $false
  )

  $psi = New-Object System.Diagnostics.ProcessStartInfo
  $psi.FileName = 'node'
  $argsList = @("`"$verifyScript`"", '--from-env-vars')
  if ($CreateDbIfMissing) {
    $argsList += '--create-db-if-missing'
  }
  $psi.Arguments = $argsList -join ' '
  $psi.WorkingDirectory = $ProjectDir
  $psi.RedirectStandardOutput = $true
  $psi.RedirectStandardError = $true
  $psi.UseShellExecute = $false
  $psi.EnvironmentVariables['SM_TEST_PGHOST'] = $PgHost
  $psi.EnvironmentVariables['SM_TEST_PGPORT'] = $PgPort
  $psi.EnvironmentVariables['SM_TEST_PGDATABASE'] = $PgDatabase
  $psi.EnvironmentVariables['SM_TEST_PGUSER'] = $PgUser
  $psi.EnvironmentVariables['SM_TEST_PGPASSWORD'] = $PgPassword
  $psi.EnvironmentVariables['SM_TEST_PGSSL'] = $(if ($UseSsl) { 'true' } else { 'false' })

  $proc = [System.Diagnostics.Process]::Start($psi)
  $stdout = $proc.StandardOutput.ReadToEnd()
  $stderr = $proc.StandardError.ReadToEnd()
  $proc.WaitForExit()

  $parsed = $null
  if ($stdout -and $stdout.Trim()) {
    try {
      $parsed = $stdout.Trim() | ConvertFrom-Json
    } catch {}
  }
  return @{
    ExitCode = $proc.ExitCode
    Result = $parsed
    Stdout = $stdout
    Stderr = $stderr
  }
}

$nonInteractive = ($env:SM_NONINTERACTIVE_PG -eq '1')
$detection = Find-LocalPostgres

Write-Host ''
Write-Host '--- Existing PostgreSQL Detection ---'
if ($detection.Services.Count -gt 0) {
  foreach ($svc in $detection.Services) {
    Write-Host ("[OK] Found Windows PostgreSQL service: {0} ({1})" -f $svc.Name, $svc.Status)
  }
}
if ($detection.PsqlPaths.Count -gt 0) {
  Write-Host ("[OK] Found psql binary: {0}" -f $detection.PsqlPaths[0])
}
if ($detection.Listening5432) {
  Write-Host '[OK] PostgreSQL port 127.0.0.1:5432 is accepting connections.'
}

if (-not $detection.Detected -and -not $nonInteractive) {
  Write-Host '[INFO] No local PostgreSQL service or port 5432 listener was detected.'
  Write-Host ''
  Write-Host 'To run SocialManager, you need either Docker Desktop OR a PostgreSQL server:'
  Write-Host '  Option 1 (Easiest): Install Docker Desktop -> https://www.docker.com/products/docker-desktop/'
  Write-Host '                      Open Docker Desktop until "Engine running", then re-run setup.bat.'
  Write-Host '  Option 2 (No Docker): Install PostgreSQL 16+ -> https://www.postgresql.org/download/windows/'
  Write-Host '                      Start the PostgreSQL service, then re-run setup.bat.'
  Write-Host ''
  if ($ForcePromptIfNoLocal) {
    $ans = Read-Host 'Do you already have a local or remote PostgreSQL server to configure now? [y/N]'
    if ($ans -notmatch '^(y|yes)$') {
      exit 2
    }
  }
}

$configured = $false
$finalHost = '127.0.0.1'
$finalPort = '5432'
$finalDb = 'socialmanager'
$finalUser = 'postgres'
$finalPass = ''
$finalSsl = $false

while (-not $configured) {
  if ($nonInteractive) {
    $finalHost = if ($env:SM_PG_HOST) { $env:SM_PG_HOST } else { '127.0.0.1' }
    $finalPort = if ($env:SM_PG_PORT) { $env:SM_PG_PORT } else { '5432' }
    $finalDb = if ($env:SM_PG_DATABASE) { $env:SM_PG_DATABASE } else { 'socialmanager' }
    $finalUser = if ($env:SM_PG_USER) { $env:SM_PG_USER } else { 'postgres' }
    $finalPass = if ($env:SM_PG_PASSWORD) { $env:SM_PG_PASSWORD } else { '' }
    $finalSsl = ($env:SM_PG_SSL -eq 'true')
  } else {
    Write-Host ''
    Write-Host 'Enter your PostgreSQL connection details (press Enter to accept defaults):'
    $inHost = Read-Host "  Host [$finalHost]"
    if ($inHost.Trim()) { $finalHost = $inHost.Trim() }

    $inPort = Read-Host "  Port [$finalPort]"
    if ($inPort.Trim()) { $finalPort = $inPort.Trim() }

    $inDb = Read-Host "  Database name [$finalDb]"
    if ($inDb.Trim()) { $finalDb = $inDb.Trim() }

    $inUser = Read-Host "  Username [$finalUser]"
    if ($inUser.Trim()) { $finalUser = $inUser.Trim() }

    $finalPass = Read-PlainPassword '  Password (input hidden)'

    $inSsl = Read-Host '  Use SSL? [y/N]'
    $finalSsl = ($inSsl -match '^(y|yes)$')
  }

  Write-Host ("Validating PostgreSQL connection to {0}:{1}/{2}..." -f $finalHost, $finalPort, $finalDb)
  $check = Invoke-VerifyPg -PgHost $finalHost -PgPort $finalPort -PgDatabase $finalDb -PgUser $finalUser -PgPassword $finalPass -UseSsl $finalSsl

  if ($check.ExitCode -eq 0 -and $check.Result -and $check.Result.ok) {
    Write-Host ("[OK] Connected to PostgreSQL database '{0}' at {1}:{2}." -f $check.Result.database, $check.Result.host, $check.Result.port)
    $configured = $true
    break
  }

  $errCode = if ($check.Result) { $check.Result.code } else { 'UNKNOWN' }
  $errMsg = if ($check.Result) { $check.Result.error } else { $check.Stderr }

  if ($errCode -eq '3D000') {
    Write-Host ("[INFO] Connected to PostgreSQL server, but database '{0}' does not exist yet." -f $finalDb)
    $createChoice = if ($nonInteractive) { 'y' } else { Read-Host ("Create database '{0}' on {1}:{2}? [Y/n]" -f $finalDb, $finalHost, $finalPort) }
    if ($createChoice -eq '' -or $createChoice -match '^(y|yes)$') {
      $createCheck = Invoke-VerifyPg -PgHost $finalHost -PgPort $finalPort -PgDatabase $finalDb -PgUser $finalUser -PgPassword $finalPass -UseSsl $finalSsl -CreateDbIfMissing $true
      if ($createCheck.ExitCode -eq 0 -and $createCheck.Result -and $createCheck.Result.ok) {
        Write-Host ("[OK] Database '{0}' is ready and verified." -f $finalDb)
        $configured = $true
        break
      }
      $errMsg = if ($createCheck.Result) { $createCheck.Result.error } else { $createCheck.Stderr }
      Write-Host ("[ERROR] Could not create database '{0}': {1}" -f $finalDb, $errMsg)
    }
  } else {
    Write-Host ("[ERROR] PostgreSQL connection failed ({0}): {1}" -f $errCode, $errMsg)
    Write-Host '        Tips:'
    Write-Host '        - Verify the PostgreSQL service is running in Windows Services (services.msc).'
    Write-Host '        - Confirm host, port, username, and password are correct.'
  }

  if ($nonInteractive) {
    exit 1
  }

  $retry = Read-Host 'Try entering connection details again? [Y/n]'
  if ($retry -ne '' -and $retry -notmatch '^(y|yes)$') {
    exit 1
  }
}

$masterKey = New-HexSecret 32
$jwtSecret = New-HexSecret 32
$oauthSecret = New-HexSecret 32

$encodedUser = [uri]::EscapeDataString($finalUser)
$encodedPass = [uri]::EscapeDataString($finalPass)
$encodedDb = [uri]::EscapeDataString($finalDb)
if ($finalPass) {
  $dbUrl = "postgresql://${encodedUser}:${encodedPass}@${finalHost}:${finalPort}/${encodedDb}"
} else {
  $dbUrl = "postgresql://${encodedUser}@${finalHost}:${finalPort}/${encodedDb}"
}

$lines = [System.IO.File]::ReadAllLines($envExamplePath)
$out = foreach ($l in $lines) {
  if ($l -match '^POSTGRES_USER=') { 'POSTGRES_USER=' + $finalUser }
  elseif ($l -match '^POSTGRES_PASSWORD=') { 'POSTGRES_PASSWORD=' }
  elseif ($l -match '^POSTGRES_DB=') { 'POSTGRES_DB=' + $finalDb }
  elseif ($l -match '^DATABASE_URL=') { 'DATABASE_URL=' + $dbUrl }
  elseif ($l -match '^PGSSL=') { 'PGSSL=' + $(if ($finalSsl) { 'true' } else { 'false' }) }
  elseif ($l -match '^SOCIALMANAGER_MASTER_KEY=') { 'SOCIALMANAGER_MASTER_KEY=' + $masterKey }
  elseif ($l -match '^AUTH_JWT_SECRET=') { 'AUTH_JWT_SECRET=' + $jwtSecret }
  elseif ($l -match '^OAUTH_STATE_SECRET=') { 'OAUTH_STATE_SECRET=' + $oauthSecret }
  else { $l }
}

$nl = [Environment]::NewLine
[System.IO.File]::WriteAllText($envFilePath, (($out -join $nl) + $nl), (New-Object System.Text.UTF8Encoding($false)))
Write-Host '[OK] Created .env with validated PostgreSQL connection and generated security secrets.'
exit 0
