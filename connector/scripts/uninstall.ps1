[CmdletBinding()]
param(
    [string]$InstallDirectory = "$env:LOCALAPPDATA\Mailflow\OutlookConnector",
    [switch]$KeepData
)

$ErrorActionPreference = "Stop"
Get-Process -Name "mailflow-outlook-connector" -ErrorAction SilentlyContinue | Stop-Process -ErrorAction SilentlyContinue
Remove-ItemProperty -Path "HKCU:\Software\Microsoft\Windows\CurrentVersion\Run" -Name "MailflowOutlookConnector" -ErrorAction SilentlyContinue

if ($KeepData) {
    Get-ChildItem -Path $InstallDirectory -File -ErrorAction SilentlyContinue |
        Where-Object { $_.Name -notin @("connector.json") } |
        Remove-Item -Force
    Remove-Item -Recurse -Force (Join-Path $InstallDirectory "scripts") -ErrorAction SilentlyContinue
    Write-Host "Connector binaries removed; configuration, state, and exports were retained in $InstallDirectory"
} else {
    Remove-Item -Recurse -Force $InstallDirectory -ErrorAction SilentlyContinue
    Write-Host "Connector and local data removed from $InstallDirectory"
}
