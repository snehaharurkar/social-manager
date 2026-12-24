# Starts the local portable PostgreSQL that SocialManager uses, if it is not already accepting connections.
# Only runs pg_ctl start: it never creates, resets or deletes a database.
#
# Defaults point at the cluster in use on this PC. Override with environment variables:
#   SM_PG_BIN   folder that holds pg_ctl.exe and pg_isready.exe
#   SM_PG_DATA  the cluster's data folder
#   SM_PG_LOG   log file for the server's output
param([int]$Port = 5432)

$bin  = if ($env:SM_PG_BIN)  { $env:SM_PG_BIN }  else { Join-Path $env:LOCALAPPDATA 'postgres-portable\pgsql\bin' }
$data = if ($env:SM_PG_DATA) { $env:SM_PG_DATA } else { Join-Path $env:LOCALAPPDATA 'postgres-portable\pgdata-live' }
$log  = if ($env:SM_PG_LOG)  { $env:SM_PG_LOG }  else { Join-Path $env:LOCALAPPDATA 'postgres-portable\postgres-live.log' }

$pgCtl = Join-Path $bin 'pg_ctl.exe'
$pgIsReady = Join-Path $bin 'pg_isready.exe'

if (-not (Test-Path $pgCtl) -or -not (Test-Path (Join-Path $data 'PG_VERSION'))) {
  Write-Output "[INFO] No local PostgreSQL cluster found at $data; skipping auto-start."
  exit 2
}

& $pgIsReady -h 127.0.0.1 -p $Port -q
if ($LASTEXITCODE -eq 0) { Write-Output '[OK] PostgreSQL is already running.'; exit 0 }

Write-Output "Starting local PostgreSQL ($data) on port $Port..."
# Run pg_ctl from its own hidden window so closing this console does not stop the database.
$pgArgs = @('start', '-D', "`"$data`"", '-l', "`"$log`"", '-o', "`"-h 127.0.0.1 -p $Port`"", '-w', '-t', '120')
# WaitForExit waits for pg_ctl only; Start-Process -Wait would also wait for the postgres server it leaves running.
$proc = Start-Process -FilePath $pgCtl -ArgumentList $pgArgs -WindowStyle Hidden -PassThru
$proc.WaitForExit(130000) | Out-Null
for ($i = 0; $i -lt 60; $i++) {
  & $pgIsReady -h 127.0.0.1 -p $Port -q
  if ($LASTEXITCODE -eq 0) { Write-Output '[OK] Local PostgreSQL started.'; exit 0 }
  Start-Sleep -Seconds 2
}
Write-Output "[ERROR] PostgreSQL did not start. See $log"
exit 1
