# Stops the SocialManager backend (server/index.js) and worker (server/worker.js).
# Sends Ctrl+C first so they shut down cleanly, then force-stops anything still running after 8 seconds.
# PostgreSQL, uploads and .env are not touched.
$ErrorActionPreference = 'SilentlyContinue'

$nodeProcs = @(Get-CimInstance Win32_Process -Filter "Name='node.exe'" |
  Where-Object { $_.CommandLine -match 'server[\\/](index|worker)\.js' })
$cmdHosts = @(Get-Process -Name cmd |
  Where-Object { $_.MainWindowTitle -like 'SocialManager Backend*' -or $_.MainWindowTitle -like 'SocialManager Worker*' })

if ($nodeProcs.Count -eq 0 -and $cmdHosts.Count -eq 0) {
  Write-Output '[INFO] No running SocialManager backend or worker processes were found.'
  exit 0
}

# Ctrl+C is sent from a separate hidden PowerShell that attaches to the target's console,
# so this window is not interrupted.
$ctrlCTemplate = @'
$sig = '[DllImport("kernel32.dll",SetLastError=true)]public static extern bool FreeConsole();[DllImport("kernel32.dll",SetLastError=true)]public static extern bool AttachConsole(uint dwProcessId);[DllImport("kernel32.dll",SetLastError=true)]public static extern bool SetConsoleCtrlHandler(IntPtr h,bool a);[DllImport("kernel32.dll",SetLastError=true)]public static extern bool GenerateConsoleCtrlEvent(uint e,uint g);'
Add-Type -MemberDefinition $sig -Name WinCtrl -Namespace Native
[Native.WinCtrl]::FreeConsole() | Out-Null
if ([Native.WinCtrl]::AttachConsole(__PID__)) {
  [Native.WinCtrl]::SetConsoleCtrlHandler([IntPtr]::Zero, $true) | Out-Null
  [Native.WinCtrl]::GenerateConsoleCtrlEvent(0, 0) | Out-Null
  Start-Sleep -Milliseconds 150
  [Native.WinCtrl]::FreeConsole() | Out-Null
}
'@

foreach ($np in $nodeProcs) {
  $role = if ($np.CommandLine -match 'worker\.js') { 'Worker' } else { 'Backend' }
  Write-Output ("Sending graceful shutdown signal (Ctrl+C) to SocialManager $role (PID $($np.ProcessId))...")
  $script = $ctrlCTemplate.Replace('__PID__', [string][uint32]$np.ProcessId)
  $b64 = [Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($script))
  Start-Process -FilePath 'powershell.exe' -ArgumentList @('-NoProfile', '-WindowStyle', 'Hidden', '-EncodedCommand', $b64) -Wait | Out-Null
}

$deadline = (Get-Date).AddSeconds(8)
while ((Get-Date) -lt $deadline) {
  $alive = @($nodeProcs | Where-Object { Get-Process -Id $_.ProcessId })
  if ($alive.Count -eq 0) { break }
  Start-Sleep -Milliseconds 250
}

foreach ($np in $nodeProcs) {
  if (Get-Process -Id $np.ProcessId) {
    Write-Output ("Process PID $($np.ProcessId) did not exit in time; terminating...")
    Stop-Process -Id $np.ProcessId -Force
  } else {
    Write-Output ("[OK] Process PID $($np.ProcessId) stopped gracefully.")
  }
}

foreach ($ch in $cmdHosts) {
  $p = Get-Process -Id $ch.Id
  if ($p) {
    $p.CloseMainWindow() | Out-Null
    Start-Sleep -Milliseconds 300
    if (Get-Process -Id $ch.Id) { Stop-Process -Id $ch.Id -Force }
  }
}
exit 0
