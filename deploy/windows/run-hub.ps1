<#
  Runs the Token Monitor org hub and restarts it if it exits. Started at boot
  by the "Token Monitor Org Hub" scheduled task that install-hub.ps1 creates.
  Node reads the env file itself (--env-file), so TOKEN_MONITOR_SECRET and
  TOKEN_MONITOR_ADMIN_PASSWORD never appear on a command line.
  ASCII only (Windows PowerShell 5.1).
#>
param(
  [Parameter(Mandatory = $true)][string]$RepoDir,
  [Parameter(Mandatory = $true)][string]$EnvFile,
  [Parameter(Mandatory = $true)][string]$NodePath,
  [string]$LogDir = (Join-Path $RepoDir 'data\logs')
)

$ErrorActionPreference = 'Continue'
New-Item -ItemType Directory -Force -Path $LogDir | Out-Null
$log = Join-Path $LogDir 'org-hub.log'

$pause = 5
while ($true) {
  if ((Test-Path $log) -and (Get-Item $log).Length -gt 10MB) { Move-Item -Force $log "$log.1" }
  Add-Content -Path $log -Value ('{0} [run-hub] starting org hub' -f (Get-Date -Format 's')) -Encoding UTF8
  $started = Get-Date
  $info = New-Object System.Diagnostics.ProcessStartInfo
  $info.FileName = $env:ComSpec
  $info.Arguments = "/d /s /c `"`"$NodePath`" --env-file=`"$EnvFile`" src\org\server.js >> `"$log`" 2>&1`""
  $info.WorkingDirectory = $RepoDir
  $info.UseShellExecute = $false
  $info.CreateNoWindow = $true
  try {
    $process = [System.Diagnostics.Process]::Start($info)
    $process.WaitForExit()
    $code = $process.ExitCode
  } catch {
    $code = -1
  }
  $ranFor = ((Get-Date) - $started).TotalSeconds
  if ($ranFor -gt 300) { $pause = 5 } else { $pause = [Math]::Min($pause * 2, 120) }
  Add-Content -Path $log -Value ('{0} [run-hub] org hub exited with code {1}; restarting in {2} s' -f (Get-Date -Format 's'), $code, $pause) -Encoding UTF8
  Start-Sleep -Seconds $pause
}
