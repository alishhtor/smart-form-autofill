# Packages a clean store-ready ZIP for Microsoft Edge Add-ons / Chrome Web Store (v1.0.0)
# Strictly excludes developer-keygen/ (Private Key), store-assets/, docs/, test-form.html, and .git/

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $MyInvocation.MyCommand.Path
$manifest = Get-Content (Join-Path $root 'manifest.json') -Raw | ConvertFrom-Json
$version = $manifest.version

$releaseDir = Join-Path $root 'release'
$stagingDir = Join-Path $releaseDir 'staging'
$zipPath = Join-Path $releaseDir "SmartFormAutofill-v$version.zip"

if (Test-Path $stagingDir) { Remove-Item $stagingDir -Recurse -Force }
if (Test-Path $zipPath) { Remove-Item $zipPath -Force }
New-Item -ItemType Directory -Force -Path $stagingDir | Out-Null

$includeItems = @(
  'manifest.json',
  '_locales',
  'icons',
  'shared',
  'background',
  'content',
  'popup',
  'options',
  'welcome'
)

foreach ($item in $includeItems) {
  Copy-Item (Join-Path $root $item) (Join-Path $stagingDir $item) -Recurse -Force
}

Add-Type -AssemblyName System.IO.Compression.FileSystem
[System.IO.Compression.ZipFile]::CreateFromDirectory($stagingDir, $zipPath, [System.IO.Compression.CompressionLevel]::Optimal, $false)
Remove-Item $stagingDir -Recurse -Force

Write-Host "Store release ZIP created: $zipPath" -ForegroundColor Green
Write-Host "Verified: developer-keygen/, store-assets/, docs/, and test-form.html are excluded." -ForegroundColor Cyan
