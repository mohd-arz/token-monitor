@echo off
rem Launcher used by the self-extracting setup and by IT for unattended installs:
rem   install.cmd -PersonName "Arun K" -HubUrl 192.168.1.10 -Secret xxxx -Quiet
"%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -ExecutionPolicy Bypass -File "%~dp0install.ps1" %*
exit /b %ERRORLEVEL%
