<#
.SYNOPSIS
  Sets up this Windows PC as the always-on Token Monitor org hub.

.DESCRIPTION
  Registers a "Token Monitor Org Hub" scheduled task that starts the hub at
  boot (before anyone signs in) and keeps it running, and opens the hub's TCP
  port in Windows Firewall for Domain and Private networks. Run it from an
  elevated PowerShell in a repository checkout where `npm ci --omit=dev` has
  been run. Re-running it updates the task and the rule.

  The env file must set TOKEN_MONITOR_SECRET and TOKEN_MONITOR_ADMIN_PASSWORD;
  TOKEN_MONITOR_PORT is optional (default 17321). Use -WhatIf to see the
  changes without making them. See docs/org/install.md.

.EXAMPLE
  powershell -ExecutionPolicy Bypass -File deploy\windows\install-hub.ps1
.EXAMPLE
  powershell -ExecutionPolicy Bypass -File deploy\windows\install-hub.ps1 -EnvFile D:\tm\hub.env -WhatIf
#>
[CmdletBinding(SupportsShouldProcess = $true)]
param(
  [string]$RepoDir,
  [string]$EnvFile,
  [string]$NodePath
)

$ErrorActionPreference = 'Stop'
# $PSScriptRoot is empty in param defaults on Windows PowerShell 5.1.
if (-not $RepoDir) { $RepoDir = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path }
$TaskName = 'Token Monitor Org Hub'
$RuleName = 'TokenMonitorOrgHub'
if (-not $EnvFile) { $EnvFile = Join-Path $RepoDir '.env' }

function Read-EnvValue([string]$Path, [string]$Key) {
  foreach ($line in (Get-Content -Path $Path)) {
    if ($line -match "^\s*$Key\s*=\s*(.*)$") {
      return ($Matches[1].Trim() -replace "^'(.*)'$", '$1' -replace '^"(.*)"$', '$1')
    }
  }
  return ''
}

# --- checks ------------------------------------------------------------------

$identity = [Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()
$isAdmin = $identity.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
if (-not $isAdmin -and -not $WhatIfPreference) {
  throw 'Run this from an elevated PowerShell (Run as administrator): it registers a boot task and a firewall rule.'
}
if (-not (Test-Path (Join-Path $RepoDir 'src\org\server.js'))) { throw "$RepoDir is not a Token Monitor checkout (src\org\server.js missing)." }
if (-not (Test-Path (Join-Path $RepoDir 'node_modules\dotenv'))) { throw "Dependencies are missing: run 'npm ci --omit=dev' in $RepoDir first." }

if (-not $NodePath) {
  $command = Get-Command node.exe -ErrorAction SilentlyContinue
  if (-not $command) { throw 'node.exe not found on PATH; install Node.js 22 LTS or pass -NodePath.' }
  $NodePath = $command.Source
}
$nodeVersion = (& $NodePath --version).TrimStart('v')
if ([version]$nodeVersion -lt [version]'22.22.0') { throw "Node $nodeVersion is too old; the hub needs 22.22.0 or newer." }

if (-not (Test-Path $EnvFile)) { throw "Env file $EnvFile not found. Copy deploy\windows\hub.env.example there and fill it in." }
$EnvFile = (Resolve-Path $EnvFile).Path
foreach ($key in @('TOKEN_MONITOR_SECRET', 'TOKEN_MONITOR_ADMIN_PASSWORD')) {
  if (-not (Read-EnvValue $EnvFile $key)) { throw "$key is empty in $EnvFile." }
}
$portText = Read-EnvValue $EnvFile 'TOKEN_MONITOR_PORT'
$Port = $(if ($portText) { [int]$portText } else { 17321 })

Write-Host "Repository : $RepoDir"
Write-Host "Env file   : $EnvFile"
Write-Host "Node       : $NodePath ($nodeVersion)"
Write-Host "Port       : $Port"

# --- scheduled task ------------------------------------------------------------

$runner = Join-Path $PSScriptRoot 'run-hub.ps1'
$powershell = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
$arguments = "-NoProfile -NonInteractive -ExecutionPolicy Bypass -File `"$runner`" -RepoDir `"$RepoDir`" -EnvFile `"$EnvFile`" -NodePath `"$NodePath`""
if ($PSCmdlet.ShouldProcess($TaskName, "Register boot task: $powershell $arguments")) {
  $action = New-ScheduledTaskAction -Execute $powershell -Argument $arguments -WorkingDirectory $RepoDir
  $trigger = New-ScheduledTaskTrigger -AtStartup
  $principal = New-ScheduledTaskPrincipal -UserId 'SYSTEM' -LogonType ServiceAccount -RunLevel Highest
  $settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable `
    -ExecutionTimeLimit ([TimeSpan]::Zero) -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1) -MultipleInstances IgnoreNew
  try { Stop-ScheduledTask -TaskName $TaskName -ErrorAction Stop } catch { }
  Register-ScheduledTask -TaskName $TaskName -Action $action -Trigger $trigger -Principal $principal -Settings $settings `
    -Description 'Token Monitor org hub: receives usage from employee PCs and serves the /admin dashboard.' -Force | Out-Null
}

# --- firewall ------------------------------------------------------------------

if ($PSCmdlet.ShouldProcess($RuleName, "Allow inbound TCP $Port (Domain, Private)")) {
  Get-NetFirewallRule -Name $RuleName -ErrorAction SilentlyContinue | Remove-NetFirewallRule
  New-NetFirewallRule -Name $RuleName -DisplayName 'Token Monitor Org Hub' -Direction Inbound -Protocol TCP `
    -LocalPort $Port -Action Allow -Profile Domain, Private | Out-Null
}

# --- start ---------------------------------------------------------------------

if ($PSCmdlet.ShouldProcess($TaskName, 'Start now and wait for /api/health')) {
  # A re-run must not leave the previous hub process holding the port.
  Get-CimInstance Win32_Process -Filter "Name = 'node.exe'" |
    Where-Object { $_.CommandLine -and $_.CommandLine.Contains('src\org\server.js') -and $_.CommandLine.Contains($EnvFile) } |
    ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
  Start-ScheduledTask -TaskName $TaskName
  $deadline = (Get-Date).AddSeconds(30)
  $healthy = $false
  while (-not $healthy -and (Get-Date) -lt $deadline) {
    Start-Sleep -Seconds 2
    try { $healthy = (Invoke-RestMethod -Uri "http://127.0.0.1:$Port/api/health" -TimeoutSec 3).ok } catch { }
  }
  if (-not $healthy) { throw "The hub did not answer on port $Port within 30 s. See $RepoDir\data\logs\org-hub.log." }
  $addresses = Get-NetIPAddress -AddressFamily IPv4 -ErrorAction SilentlyContinue |
    Where-Object { $_.IPAddress -notlike '127.*' -and $_.IPAddress -notlike '169.254.*' } | ForEach-Object { $_.IPAddress }
  Write-Host ''
  Write-Host 'Org hub is running.'
  foreach ($address in $addresses) { Write-Host "  Dashboard:   http://${address}:$Port/admin    (agents use $address as the hub address)" }
}
