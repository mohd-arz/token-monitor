<#
.SYNOPSIS
  Installs the Token Monitor org agent for the current Windows user.

.DESCRIPTION
  Unpacks payload.zip (bundled Node runtime, agent, tokscale) into
  %LOCALAPPDATA%\Programs\TokenMonitorAgent, writes the agent settings, and
  registers a per-user logon task that keeps the agent running. No admin
  rights are needed. Run without parameters for the setup window, or pass
  -PersonName, -HubUrl, -Secret and -Quiet for an unattended install.
  Re-running it upgrades in place and keeps the saved secret when -Secret is
  left empty.

  This file must stay ASCII: Windows PowerShell 5.1 reads BOM-less scripts in
  the ANSI code page.
#>
[CmdletBinding()]
param(
  [string]$PersonName,
  [string]$HubUrl,
  [string]$Secret,
  [string]$InstallDir = (Join-Path $env:LOCALAPPDATA 'Programs\TokenMonitorAgent'),
  [switch]$Quiet,
  [switch]$SkipHubCheck,
  [switch]$NoStart
)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version 3

$ProductName = 'Token Monitor Agent'
$TaskName = 'Token Monitor Agent'
$UninstallKey = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\TokenMonitorAgent'
$PayloadZip = Join-Path $PSScriptRoot 'payload.zip'
$LogDir = Join-Path $InstallDir 'logs'
$InstallLog = Join-Path $LogDir 'install.log'
$InstallInfoPath = Join-Path $InstallDir 'install.json'

New-Item -ItemType Directory -Force -Path $LogDir | Out-Null

function Write-Log([string]$Message) {
  $line = '{0} {1}' -f (Get-Date -Format 's'), $Message
  Add-Content -Path $InstallLog -Value $line -Encoding UTF8
  if ($Quiet) { Write-Host $Message }
}

if (-not $Quiet) {
  Add-Type -AssemblyName System.Windows.Forms
  Add-Type -AssemblyName System.Drawing
  [System.Windows.Forms.Application]::EnableVisualStyles()
}

function Show-Message([string]$Text, [string]$Icon = 'Information', [string]$Buttons = 'OK') {
  if ($Quiet) { Write-Host $Text; return 'OK' }
  return [string][System.Windows.Forms.MessageBox]::Show($Text, $ProductName, $Buttons, $Icon)
}

function Fail([string]$Text) {
  Write-Log "ERROR: $Text"
  [void](Show-Message "$Text`r`n`r`nDetails: $InstallLog" 'Error')
  exit 1
}

function Read-InstallInfo {
  if (Test-Path $InstallInfoPath) {
    try { return Get-Content -Raw -Path $InstallInfoPath | ConvertFrom-Json } catch { return $null }
  }
  return $null
}

function Show-SetupForm($Defaults, [bool]$HasSavedSecret) {
  $form = New-Object System.Windows.Forms.Form
  $form.Text = "$ProductName setup"
  $form.StartPosition = 'CenterScreen'
  $form.FormBorderStyle = 'FixedDialog'
  $form.MaximizeBox = $false
  $form.MinimizeBox = $false
  $form.ClientSize = New-Object System.Drawing.Size(460, 300)
  $form.TopMost = $true

  $intro = New-Object System.Windows.Forms.Label
  $intro.Text = "This PC will report Claude and Cursor usage numbers (no project names or chat titles) to your office hub. Your manager gives you the hub address and secret."
  $intro.SetBounds(16, 12, 428, 48)
  $form.Controls.Add($intro)

  $y = 68
  $fields = @{}
  foreach ($spec in @(
      @{ Key = 'name'; Label = 'Your name (as your manager knows you)'; Value = $Defaults.name; Secret = $false },
      @{ Key = 'hub'; Label = 'Hub address (for example 192.168.1.10)'; Value = $Defaults.hub; Secret = $false },
      @{ Key = 'secret'; Label = $(if ($HasSavedSecret) { 'Hub secret (leave empty to keep the saved one)' } else { 'Hub secret' }); Value = ''; Secret = $true }
    )) {
    $label = New-Object System.Windows.Forms.Label
    $label.Text = $spec.Label
    $label.SetBounds(16, $y, 428, 18)
    $form.Controls.Add($label)
    $box = New-Object System.Windows.Forms.TextBox
    $box.SetBounds(16, ($y + 20), 428, 24)
    $box.Text = [string]$spec.Value
    if ($spec.Secret) { $box.UseSystemPasswordChar = $true }
    $form.Controls.Add($box)
    $fields[$spec.Key] = $box
    $y += 56
  }

  $ok = New-Object System.Windows.Forms.Button
  $ok.Text = 'Install'
  $ok.SetBounds(256, 256, 90, 28)
  $ok.DialogResult = [System.Windows.Forms.DialogResult]::OK
  $form.Controls.Add($ok)
  $form.AcceptButton = $ok
  $cancel = New-Object System.Windows.Forms.Button
  $cancel.Text = 'Cancel'
  $cancel.SetBounds(354, 256, 90, 28)
  $cancel.DialogResult = [System.Windows.Forms.DialogResult]::Cancel
  $form.Controls.Add($cancel)
  $form.CancelButton = $cancel

  $result = $form.ShowDialog()
  $values = @{ name = $fields.name.Text.Trim(); hub = $fields.hub.Text.Trim(); secret = $fields.secret.Text.Trim() }
  $form.Dispose()
  if ($result -ne [System.Windows.Forms.DialogResult]::OK) { return $null }
  return $values
}

$script:ProgressForm = $null
function Show-Progress([string]$Text) {
  Write-Log $Text
  if ($Quiet) { return }
  if (-not $script:ProgressForm) {
    $script:ProgressForm = New-Object System.Windows.Forms.Form
    $script:ProgressForm.Text = $ProductName
    $script:ProgressForm.StartPosition = 'CenterScreen'
    $script:ProgressForm.FormBorderStyle = 'FixedDialog'
    $script:ProgressForm.ControlBox = $false
    $script:ProgressForm.ClientSize = New-Object System.Drawing.Size(380, 70)
    $label = New-Object System.Windows.Forms.Label
    $label.Name = 'status'
    $label.SetBounds(16, 24, 348, 24)
    $script:ProgressForm.Controls.Add($label)
    $script:ProgressForm.Show()
  }
  $script:ProgressForm.Controls['status'].Text = $Text
  [System.Windows.Forms.Application]::DoEvents()
}
function Close-Progress {
  if ($script:ProgressForm) { $script:ProgressForm.Close(); $script:ProgressForm.Dispose(); $script:ProgressForm = $null }
}

function Stop-Agent {
  try { Stop-ScheduledTask -TaskName $TaskName -ErrorAction Stop } catch { }
  $prefix = $InstallDir.TrimEnd('\') + '\'
  $runner = Join-Path $InstallDir 'run-agent.ps1'
  # Supervisor first, so it cannot restart node while node is being stopped.
  Get-CimInstance Win32_Process -Filter "Name = 'powershell.exe'" |
    Where-Object { $_.CommandLine -and $_.CommandLine.Contains($runner) } |
    ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
  Get-CimInstance Win32_Process -Filter "Name = 'node.exe'" |
    Where-Object { $_.ExecutablePath -and $_.ExecutablePath.StartsWith($prefix, [StringComparison]::OrdinalIgnoreCase) } |
    ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
  Start-Sleep -Milliseconds 500
}

function Expand-Payload([string]$Destination) {
  if (Test-Path $Destination) { Remove-Item -Recurse -Force $Destination }
  New-Item -ItemType Directory -Force -Path $Destination | Out-Null
  $tar = Join-Path $env:SystemRoot 'System32\tar.exe'
  if (Test-Path $tar) {
    & $tar -xf $PayloadZip -C $Destination
    if ($LASTEXITCODE -ne 0) { throw "tar.exe could not unpack the payload (exit $LASTEXITCODE)" }
  } else {
    Expand-Archive -Path $PayloadZip -DestinationPath $Destination -Force
  }
}

function Install-Files {
  $staging = Join-Path $InstallDir '_new'
  Expand-Payload $staging
  $envFile = Join-Path $InstallDir 'app\.env'
  $savedEnv = $null
  if (Test-Path $envFile) { $savedEnv = Get-Content -Raw -Path $envFile }
  foreach ($name in @('app', 'node', 'launcher.js', 'run-agent.ps1', 'uninstall.ps1', 'BUILD.json')) {
    $target = Join-Path $InstallDir $name
    if (Test-Path $target) { Remove-Item -Recurse -Force $target }
    Move-Item -Path (Join-Path $staging $name) -Destination $target
  }
  Remove-Item -Recurse -Force $staging
  if ($null -ne $savedEnv) { [IO.File]::WriteAllText($envFile, $savedEnv) }
  New-Item -ItemType Directory -Force -Path (Join-Path $InstallDir 'state') | Out-Null
}

function Invoke-AgentDefaults([string[]]$Arguments, [string]$SecretValue) {
  $node = Join-Path $InstallDir 'node\node.exe'
  $script = Join-Path $InstallDir 'app\src\org\agentDefaults.js'
  $previous = $env:TOKEN_MONITOR_SECRET
  try {
    $env:TOKEN_MONITOR_SECRET = $SecretValue
    $output = & $node $script @Arguments 2>&1 | Out-String
    return @{ Code = $LASTEXITCODE; Output = $output.Trim() }
  } finally {
    $env:TOKEN_MONITOR_SECRET = $previous
  }
}

function Register-AgentStartup {
  $runner = Join-Path $InstallDir 'run-agent.ps1'
  $powershell = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
  $arguments = "-NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -File `"$runner`""
  $user = "$env:USERDOMAIN\$env:USERNAME"
  try {
    $action = New-ScheduledTaskAction -Execute $powershell -Argument $arguments -WorkingDirectory $InstallDir
    $trigger = New-ScheduledTaskTrigger -AtLogOn -User $user
    $principal = New-ScheduledTaskPrincipal -UserId $user -LogonType Interactive -RunLevel Limited
    # No time limit (the default 72 h would stop the agent), restart if the
    # supervisor itself dies, start late if a logon was missed.
    $settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable `
      -ExecutionTimeLimit ([TimeSpan]::Zero) -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1) -MultipleInstances IgnoreNew
    Register-ScheduledTask -TaskName $TaskName -Action $action -Trigger $trigger -Principal $principal -Settings $settings `
      -Description 'Reports Claude and Cursor usage numbers to the office Token Monitor hub.' -Force | Out-Null
    return 'task'
  } catch {
    # Some locked-down PCs refuse logon tasks to standard users. A Startup
    # shortcut starts the same supervisor at sign-in; it restarts node itself.
    Write-Log "Scheduled task registration failed ($($_.Exception.Message)); using the Startup folder instead."
    $shell = New-Object -ComObject WScript.Shell
    $link = $shell.CreateShortcut((Join-Path ([Environment]::GetFolderPath('Startup')) "$ProductName.lnk"))
    $link.TargetPath = $powershell
    $link.Arguments = $arguments
    $link.WorkingDirectory = $InstallDir
    $link.WindowStyle = 7
    $link.Save()
    return 'startup-folder'
  }
}

function Start-Agent([string]$Mode) {
  if ($Mode -eq 'task') {
    Start-ScheduledTask -TaskName $TaskName
  } else {
    $runner = Join-Path $InstallDir 'run-agent.ps1'
    Start-Process -FilePath (Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe') `
      -ArgumentList @('-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-ExecutionPolicy', 'Bypass', '-File', "`"$runner`"") `
      -WindowStyle Hidden
  }
}

function Register-Uninstaller([string]$Version) {
  $powershell = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
  $uninstaller = Join-Path $InstallDir 'uninstall.ps1'
  New-Item -Path $UninstallKey -Force | Out-Null
  $values = @{
    DisplayName = $ProductName
    DisplayVersion = $Version
    Publisher = 'Token Monitor (org edition)'
    InstallLocation = $InstallDir
    UninstallString = "`"$powershell`" -NoProfile -ExecutionPolicy Bypass -File `"$uninstaller`""
    QuietUninstallString = "`"$powershell`" -NoProfile -ExecutionPolicy Bypass -File `"$uninstaller`" -Quiet"
  }
  foreach ($key in $values.Keys) { Set-ItemProperty -Path $UninstallKey -Name $key -Value $values[$key] }
  Set-ItemProperty -Path $UninstallKey -Name NoModify -Value 1 -Type DWord
  Set-ItemProperty -Path $UninstallKey -Name NoRepair -Value 1 -Type DWord
}

# --- main -------------------------------------------------------------------

try {
  if (-not (Test-Path $PayloadZip)) { Fail "payload.zip is missing next to install.ps1 ($PSScriptRoot)." }
  Write-Log "Install started from $PSScriptRoot into $InstallDir"
  $previous = Read-InstallInfo
  $hasSavedSecret = Test-Path (Join-Path $InstallDir 'app\.env')
  $defaults = @{
    name = $(if ($PersonName) { $PersonName } elseif ($previous) { [string]$previous.personName } else { '' })
    hub = $(if ($HubUrl) { $HubUrl } elseif ($previous) { [string]$previous.hubUrl } else { '' })
  }

  if ($Quiet) {
    if (-not $defaults.name -or -not $defaults.hub) { Fail 'Quiet install needs -PersonName and -HubUrl (or an earlier install to reuse).' }
    if (-not $Secret -and -not $hasSavedSecret) { Fail 'Quiet install needs -Secret.' }
    $answers = @{ name = $defaults.name; hub = $defaults.hub; secret = [string]$Secret }
  } else {
    $answers = Show-SetupForm $defaults $hasSavedSecret
    if (-not $answers) { Write-Log 'Cancelled before any change.'; exit 2 }
  }

  Show-Progress 'Stopping a running agent...'
  Stop-Agent
  Show-Progress 'Copying files...'
  Install-Files
  $build = Get-Content -Raw -Path (Join-Path $InstallDir 'BUILD.json') | ConvertFrom-Json

  # Settings: agentDefaults.js validates the name and hub address; loop on
  # mistakes in interactive mode instead of failing the whole install.
  $envFile = Join-Path $InstallDir 'app\.env'
  $stateDir = Join-Path $InstallDir 'state'
  while ($true) {
    Show-Progress 'Saving settings...'
    $result = Invoke-AgentDefaults @('write', '--person', $answers.name, '--hub', $answers.hub, '--out', $envFile, '--shared-dir', $stateDir) $answers.secret
    if ($result.Code -eq 0) { break }
    $message = ($result.Output -replace '^Error:\s*', '')
    Write-Log "Settings rejected: $message"
    if ($Quiet) { Fail "Settings rejected: $message" }
    Close-Progress
    [void](Show-Message $message 'Warning')
    $answers = Show-SetupForm @{ name = $answers.name; hub = $answers.hub } (Test-Path $envFile)
    if (-not $answers) {
      if (-not (Test-Path $envFile)) {
        Write-Log 'Cancelled on a fresh install; removing files.'
        Remove-Item -Recurse -Force (Join-Path $InstallDir 'app'), (Join-Path $InstallDir 'node') -ErrorAction SilentlyContinue
        exit 2
      }
      Write-Log 'Cancelled; keeping the previous settings.'
      break
    }
  }
  $written = $result.Output | ConvertFrom-Json -ErrorAction SilentlyContinue

  if (-not $SkipHubCheck) {
    Show-Progress 'Checking the hub...'
    $check = Invoke-AgentDefaults @('check', '--env', $envFile) ''
    $checkResult = $check.Output | ConvertFrom-Json -ErrorAction SilentlyContinue
    if ($check.Code -ne 0) {
      $reason = $(if ($checkResult) { $checkResult.message } else { $check.Output })
      Write-Log "Hub check failed: $reason"
      if (-not $Quiet) {
        Close-Progress
        $choice = Show-Message "Hub check failed: $reason`r`n`r`nInstall anyway? The agent keeps retrying until the hub answers." 'Warning' 'YesNo'
        if ($choice -ne 'Yes') { Fail 'Install stopped. Run the installer again with the right hub address and secret.' }
      }
    } else {
      Write-Log "Hub check: $($checkResult.message)"
    }
  }

  Show-Progress 'Registering the startup task...'
  $mode = Register-AgentStartup
  Register-Uninstaller $build.version
  $info = [ordered]@{
    personName = $answers.name
    hubUrl = $(if ($written) { $written.hubUrl } elseif ($previous) { $previous.hubUrl } else { $answers.hub })
    deviceId = $(if ($written) { $written.deviceId } elseif ($previous) { $previous.deviceId } else { '' })
    startup = $mode
    version = $build.version
    revision = $build.revision
    installedAt = (Get-Date).ToString('o')
  }
  [IO.File]::WriteAllText($InstallInfoPath, ($info | ConvertTo-Json))

  if (-not $NoStart) {
    Show-Progress 'Starting the agent...'
    Start-Agent $mode
  }
  Close-Progress
  Write-Log "Installed $($build.version) ($($build.revision)) as $($info.deviceId), startup=$mode"
  [void](Show-Message "Installed. This PC reports to the hub as:`r`n`r`n    $($info.deviceId)`r`n`r`nIt starts automatically when you sign in. Remove it from Settings > Apps.")
  exit 0
} catch {
  Close-Progress
  Fail "Install failed: $($_.Exception.Message)"
}
