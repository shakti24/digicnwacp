$ErrorActionPreference = "Stop"
Set-Location -Path $PSScriptRoot

foreach ($c in "node", "npx") {
    if (-not (Get-Command $c -ErrorAction SilentlyContinue)) {
        Write-Host "$c was not found. Install Node.js 18 or newer from https://nodejs.org" -ForegroundColor Red
        exit 1
    }
}

# Secrets file: created once from the template; the app fills in the keys itself.
if (-not (Test-Path ".env") -and (Test-Path ".env.example")) { Copy-Item ".env.example" ".env" }

if (-not (Test-Path "node_modules")) {
    Write-Host "Installing optional dependencies..."
    npm install --no-audit --no-fund
}

Write-Host "Starting DigiCN WACP: Dashboard, Webhook and Server (OpenWA)"
Write-Host "First start downloads OpenWA, which can take a few minutes."
$env:DIGICN_OPEN_BROWSER = "1"
node app.js
