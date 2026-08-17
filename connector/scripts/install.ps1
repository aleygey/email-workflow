[CmdletBinding()]
param(
    [string]$InstallDirectory = "$env:LOCALAPPDATA\Mailflow\OutlookConnector",
    [string]$CoreBaseUrl = "http://127.0.0.1:8798",
    [Parameter(Mandatory = $true)]
    [ValidateNotNullOrEmpty()]
    [string]$ConnectorToken,
    [string]$ConnectorId = "outlook-$($env:COMPUTERNAME.ToLowerInvariant())",
    [switch]$NoAutoStart
)

$ErrorActionPreference = "Stop"
$packageRoot = Split-Path -Parent $PSScriptRoot
$executable = Join-Path $packageRoot "mailflow-outlook-connector.exe"
if (-not (Test-Path $executable)) {
    throw "mailflow-outlook-connector.exe was not found beside the package scripts directory. Extract the release zip first."
}

New-Item -ItemType Directory -Force -Path $InstallDirectory | Out-Null
Get-Process -Name "mailflow-outlook-connector" -ErrorAction SilentlyContinue | Stop-Process -ErrorAction SilentlyContinue

Get-ChildItem -Path $packageRoot -File | ForEach-Object {
    Copy-Item -Force $_.FullName (Join-Path $InstallDirectory $_.Name)
}
$installedScripts = Join-Path $InstallDirectory "scripts"
New-Item -ItemType Directory -Force -Path $installedScripts | Out-Null
Copy-Item -Recurse -Force (Join-Path $PSScriptRoot "*") $installedScripts

$configPath = Join-Path $InstallDirectory "connector.json"
if (-not (Test-Path $configPath)) {
    $examplePath = Join-Path $InstallDirectory "connector.example.json"
    $configuration = Get-Content -Raw $examplePath | ConvertFrom-Json
    $configuration.connectorId = $ConnectorId
    $configuration.coreBaseUrl = $CoreBaseUrl
    $configuration.connectorToken = $ConnectorToken
    $configuration.stateDirectory = Join-Path $InstallDirectory "state"
    $configuration.exportDirectory = Join-Path $InstallDirectory "exports"
    $configuration | ConvertTo-Json -Depth 20 | Set-Content -Encoding UTF8 $configPath
}

New-Item -ItemType Directory -Force -Path (Join-Path $InstallDirectory "state") | Out-Null
New-Item -ItemType Directory -Force -Path (Join-Path $InstallDirectory "exports") | Out-Null

# Restrict token, outbox, and exported mail data to the current user and SYSTEM.
$currentIdentity = [System.Security.Principal.WindowsIdentity]::GetCurrent().Name
& icacls.exe $InstallDirectory /inheritance:r /grant:r "${currentIdentity}:(OI)(CI)F" "SYSTEM:(OI)(CI)F" | Out-Null

$installedExecutable = Join-Path $InstallDirectory "mailflow-outlook-connector.exe"
if (-not $NoAutoStart) {
    $runCommand = '"{0}" --config "{1}"' -f $installedExecutable, $configPath
    New-Item -Path "HKCU:\Software\Microsoft\Windows\CurrentVersion\Run" -Force | Out-Null
    Set-ItemProperty -Path "HKCU:\Software\Microsoft\Windows\CurrentVersion\Run" -Name "MailflowOutlookConnector" -Value $runCommand
}

Start-Process -FilePath $installedExecutable -ArgumentList @("--config", ('"{0}"' -f $configPath))
Write-Host "Mailflow Outlook Connector installed in $InstallDirectory"
Write-Host "Configuration: $configPath"
