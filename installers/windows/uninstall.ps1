<#
.SYNOPSIS
  Removes the Token Monitor org agent for the current Windows user.

.DESCRIPTION
  Stops the agent, removes the logon task (or Startup shortcut), the Apps
  entry and the install folder including the agent's own state. Leaves the
  tokscale cache in %APPDATA%\tokscale, which other tools may share.
  The hub keeps the device until the manager deletes it in the dashboard.
  ASCII only (Windows PowerShell 5.1).
#>
[CmdletBinding()]
param(
  [string]$InstallDir,
  [switch]$Quiet
)

$ErrorActionPreference = 'Stop'
$ProductName = 'Token Monitor Agent'
$TaskName = 'Token Monitor Agent'
$UninstallKey = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\TokenMonitorAgent'
if (-not $InstallDir) { $InstallDir = $PSScriptRoot }
$InstallDir = $InstallDir.TrimEnd('\')

if (-not $Quiet) { Add-Type -AssemblyName System.Windows.Forms }
function Show-Message([string]$Text, [string]$Icon = 'Information', [string]$Buttons = 'OK') {
  if ($Quiet) { Write-Host $Text; return 'OK' }
  return [string][System.Windows.Forms.MessageBox]::Show($Text, $ProductName, $Buttons, $Icon)
}

# A script cannot delete the folder it runs from on every Windows build:
# continue from a temporary copy.
if ($PSScriptRoot.TrimEnd('\') -ieq $InstallDir -and (Test-Path (Join-Path $InstallDir 'app'))) {
  if (-not $Quiet) {
    if ((Show-Message "Remove $ProductName from this PC?" 'Question' 'YesNo') -ne 'Yes') { exit 2 }
  }
  $copy = Join-Path $env:TEMP "tm-agent-uninstall-$PID.ps1"
  Copy-Item -Path $PSCommandPath -Destination $copy -Force
  $arguments = @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', "`"$copy`"", '-InstallDir', "`"$InstallDir`"", '-Quiet')
  $process = Start-Process -FilePath (Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe') `
    -ArgumentList $arguments -WindowStyle Hidden -Wait -PassThru
  Remove-Item -Force $copy -ErrorAction SilentlyContinue
  if ($process.ExitCode -eq 0) { [void](Show-Message "$ProductName was removed.") }
  else { [void](Show-Message "Removal did not finish (code $($process.ExitCode)). Try again after signing out and back in." 'Warning') }
  exit $process.ExitCode
}

$failures = @()

try { Stop-ScheduledTask -TaskName $TaskName -ErrorAction Stop } catch { }
try {
  if (Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue) {
    Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false
  }
} catch { $failures += "scheduled task: $($_.Exception.Message)" }

$shortcut = Join-Path ([Environment]::GetFolderPath('Startup')) "$ProductName.lnk"
if (Test-Path $shortcut) { Remove-Item -Force $shortcut }

$prefix = $InstallDir + '\'
$runner = Join-Path $InstallDir 'run-agent.ps1'
Get-CimInstance Win32_Process -Filter "Name = 'powershell.exe'" |
  Where-Object { $_.CommandLine -and $_.CommandLine.Contains($runner) } |
  ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
Get-CimInstance Win32_Process -Filter "Name = 'node.exe'" |
  Where-Object { $_.ExecutablePath -and $_.ExecutablePath.StartsWith($prefix, [StringComparison]::OrdinalIgnoreCase) } |
  ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }

if (Test-Path $UninstallKey) { Remove-Item -Recurse -Force $UninstallKey }

# Files can stay locked for a moment after their process ends.
for ($attempt = 1; $attempt -le 10 -and (Test-Path $InstallDir); $attempt++) {
  try { Remove-Item -Recurse -Force $InstallDir -ErrorAction Stop } catch { Start-Sleep -Seconds 1 }
}
if (Test-Path $InstallDir) { $failures += "could not delete $InstallDir" }

if ($failures.Count -gt 0) {
  Write-Host ("Uninstall incomplete: " + ($failures -join '; '))
  exit 1
}
Write-Host "$ProductName removed from $InstallDir"
exit 0
