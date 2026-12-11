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

powershell -NoProfile -ExecutionPolicy Bypass -Command ^
"$ErrorActionPreference='SilentlyContinue'; ^
$nodeProcs = Get-CimInstance Win32_Process -Filter 'Name=''node.exe''' | Where-Object { $_.CommandLine -match 'server[\\/](index|worker)\.js' }; ^
$cmdHosts = Get-Process -Name cmd | Where-Object { $_.MainWindowTitle -like 'SocialManager Backend*' -or $_.MainWindowTitle -like 'SocialManager Worker*' }; ^
if (-not $nodeProcs -and -not $cmdHosts) { Write-Output '[INFO] No running SocialManager backend or worker processes were found.'; exit 0 }; ^
foreach ($np in $nodeProcs) { ^
  $role = if ($np.CommandLine -match 'worker\.js') { 'Worker' } else { 'Backend' }; ^
  Write-Output ('Sending graceful shutdown signal (SIGINT) to SocialManager ' + $role + ' (PID ' + $np.ProcessId + ')...'); ^
  $childScript = '$q=[char]34; $d=$q+''kernel32.dll''+$q; $sig=''[DllImport(''+$d+'',SetLastError=true)]public static extern bool FreeConsole();[DllImport(''+$d+'',SetLastError=true)]public static extern bool AttachConsole(uint dwProcessId);[DllImport(''+$d+'',SetLastError=true)]public static extern bool SetConsoleCtrlHandler(IntPtr h,bool a);[DllImport(''+$d+'',SetLastError=true)]public static extern bool GenerateConsoleCtrlEvent(uint e,uint g);''; Add-Type -MemberDefinition $sig -Name WinCtrl -Namespace Native; [Native.WinCtrl]::FreeConsole()|Out-Null; if([Native.WinCtrl]::AttachConsole(' + [uint32]$np.ProcessId + ')){ [Native.WinCtrl]::SetConsoleCtrlHandler([IntPtr]::Zero,$true)|Out-Null; [Native.WinCtrl]::GenerateConsoleCtrlEvent(0,0)|Out-Null; Start-Sleep -Milliseconds 150; [Native.WinCtrl]::FreeConsole()|Out-Null }'; ^
  $bytes = [System.Text.Encoding]::Unicode.GetBytes($childScript); ^
  $b64 = [Convert]::ToBase64String($bytes); ^
  Start-Process -FilePath 'powershell.exe' -ArgumentList @('-NoProfile','-WindowStyle','Hidden','-EncodedCommand',$b64) -Wait | Out-Null ^
}; ^
$deadline = (Get-Date).AddSeconds(8); ^
while ((Get-Date) -lt $deadline) { ^
  $alive = @(); ^
  foreach ($np in $nodeProcs) { if (Get-Process -Id $np.ProcessId) { $alive += $np } }; ^
  if ($alive.Count -eq 0) { break }; ^
  Start-Sleep -Milliseconds 250 ^
}; ^
foreach ($np in $nodeProcs) { ^
  $p = Get-Process -Id $np.ProcessId; ^
  if ($p) { ^
    Write-Output ('Process PID ' + $np.ProcessId + ' did not exit in time; terminating...'); ^
    Stop-Process -Id $np.ProcessId -Force ^
  } else { ^
    Write-Output ('[OK] Process PID ' + $np.ProcessId + ' stopped gracefully.') ^
  } ^
}; ^
foreach ($ch in $cmdHosts) { ^
  $p = Get-Process -Id $ch.Id; ^
  if ($p) { ^
    $p.CloseMainWindow() | Out-Null; ^
    Start-Sleep -Milliseconds 300; ^
    if (Get-Process -Id $ch.Id) { Stop-Process -Id $ch.Id -Force } ^
  } ^
}"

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
