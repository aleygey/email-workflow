[CmdletBinding()]
param(
    [string]$ConfigPath = "$env:LOCALAPPDATA\Mailflow\OutlookConnector\connector.json"
)

$ErrorActionPreference = "Stop"
$packageRoot = Split-Path -Parent $PSScriptRoot
$executable = Join-Path $packageRoot "mailflow-outlook-connector.exe"
if (-not (Test-Path $executable)) {
    throw "Connector executable not found: $executable"
}
if (-not (Test-Path $ConfigPath)) {
    throw "Connector configuration not found: $ConfigPath"
}

$resolvedConfig = (Resolve-Path $ConfigPath).Path
Start-Process -FilePath $executable -ArgumentList @("--config", ('"{0}"' -f $resolvedConfig))
