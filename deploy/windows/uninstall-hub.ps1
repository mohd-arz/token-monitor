<#
.SYNOPSIS
  Removes the org hub boot task and firewall rule that install-hub.ps1 added.
  Hub data (data\devices.json, data\org*.json) and the env file are kept.
  Run from an elevated PowerShell. ASCII only (Windows PowerShell 5.1).
#>
[CmdletBinding(SupportsShouldProcess = $true)]
param()

$ErrorActionPreference = 'Stop'
$TaskName = 'Token Monitor Org Hub'
$RuleName = 'TokenMonitorOrgHub'

if ($PSCmdlet.ShouldProcess($TaskName, 'Stop and unregister the boot task')) {
  if (Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue) {
    try { Stop-ScheduledTask -TaskName $TaskName -ErrorAction Stop } catch { }
    Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false
  }
  Get-CimInstance Win32_Process -Filter "Name = 'powershell.exe'" |
    Where-Object { $_.CommandLine -and $_.CommandLine.Contains('run-hub.ps1') } |
    ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
  Get-CimInstance Win32_Process -Filter "Name = 'node.exe'" |
    Where-Object { $_.CommandLine -and $_.CommandLine.Contains('--env-file') -and $_.CommandLine.Contains('src\org\server.js') } |
    ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
}
if ($PSCmdlet.ShouldProcess($RuleName, 'Remove the firewall rule')) {
  Get-NetFirewallRule -Name $RuleName -ErrorAction SilentlyContinue | Remove-NetFirewallRule
}
if (-not $WhatIfPreference) { Write-Host 'Org hub task and firewall rule removed. Data in the data\ folder was kept.' }
