<#
  Keeps the Token Monitor org agent running for the signed-in user. Started
  hidden by the logon task (or the Startup shortcut). Restarts the agent
  whenever it exits, with a growing pause after quick crashes. launcher.js
  writes the agent's output to logs\agent.log and rotates it at 5 MB.
  ASCII only (Windows PowerShell 5.1).
#>
$ErrorActionPreference = 'Continue'

$root = $PSScriptRoot
$node = Join-Path $root 'node\node.exe'
$launcher = Join-Path $root 'launcher.js'
$app = Join-Path $root 'app'
$logDir = Join-Path $root 'logs'
$log = Join-Path $logDir 'agent.log'
$supervisorLog = Join-Path $logDir 'supervisor.log'
New-Item -ItemType Directory -Force -Path $logDir | Out-Null

# One supervisor per user, even if the task and a manual start overlap.
$created = $false
$mutex = New-Object System.Threading.Mutex($true, 'Local\TokenMonitorOrgAgent', [ref]$created)
if (-not $created) { exit 0 }

function Write-Supervisor([string]$Message) {
  if ((Test-Path $supervisorLog) -and (Get-Item $supervisorLog).Length -gt 1MB) {
    Move-Item -Force -Path $supervisorLog -Destination "$supervisorLog.1"
  }
  Add-Content -Path $supervisorLog -Value ('{0} {1}' -f (Get-Date -Format 's'), $Message) -Encoding UTF8
}

$pause = 5
while ($true) {
  Write-Supervisor 'starting agent'
  $started = Get-Date
  $info = New-Object System.Diagnostics.ProcessStartInfo
  $info.FileName = $node
  $info.Arguments = "`"$launcher`" `"$app`" `"$log`""
  $info.WorkingDirectory = $app
  $info.UseShellExecute = $false
  $info.CreateNoWindow = $true
  try {
    $process = [System.Diagnostics.Process]::Start($info)
    $process.WaitForExit()
    $code = $process.ExitCode
  } catch {
    $code = -1
    Write-Supervisor "could not start node: $($_.Exception.Message)"
  }
  $ranFor = ((Get-Date) - $started).TotalSeconds
  if ($ranFor -gt 300) { $pause = 5 } else { $pause = [Math]::Min($pause * 2, 300) }
  Write-Supervisor "agent exited with code $code after $([int]$ranFor) s; restarting in $pause s"
  Start-Sleep -Seconds $pause
}
