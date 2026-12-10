[CmdletBinding()]
param([switch]$SkipBuild)
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest

if ($env:OS -ne 'Windows_NT') { throw 'This script is for native Windows.' }
$projectDir = $PSScriptRoot
$toolsDir = Join-Path $projectDir '.tools'
$localBun = Join-Path $toolsDir 'bun\bun-windows-x64\bun.exe'
$bunCommand = Get-Command bun.exe -ErrorAction SilentlyContinue
$testedBunVersion = '1.4.5'

if ($bunCommand) {
    $bunPath = $bunCommand.Source
} elseif (Test-Path -LiteralPath $localBun) {
    $bunPath = $localBun
} else {
    if ($env:PROCESSOR_ARCHITECTURE -ne 'AMD64') {
        throw 'Install Bun for your Windows architecture, add bun.exe to PATH, and rerun this script.'
    }
    New-Item -ItemType Directory -Path $toolsDir -Force | Out-Null
    $archivePath = Join-Path $toolsDir 'bun-windows-x64.zip'
    Write-Host 'Downloading Bun from the official oven-sh/bun release into .tools...'
    Invoke-WebRequest -Uri "https://github.com/oven-sh/bun/releases/download/bun-v$testedBunVersion/bun-windows-x64.zip" -OutFile $archivePath -UseBasicParsing
    Expand-Archive -LiteralPath $archivePath -DestinationPath (Join-Path $toolsDir 'bun') -Force
    $bunPath = $localBun
}

$actualBunVersion = (& $bunPath --version).Trim()
if ($LASTEXITCODE -ne 0 -or $actualBunVersion -ne $testedBunVersion) {
    throw "This Windows build is tested with Bun $testedBunVersion; found $actualBunVersion. Use the tested version before installing."
}

$gitCommand = Get-Command git.exe -ErrorAction SilentlyContinue
if (-not $gitCommand) { throw 'Install Git for Windows, including Git Bash, then reopen PowerShell.' }
$bashPath = $env:CLAUDE_CODE_GIT_BASH_PATH
if (-not $bashPath) { $bashPath = Join-Path (Split-Path $gitCommand.Source) '..\bin\bash.exe' }
if (-not (Test-Path -LiteralPath $bashPath)) { throw 'Set CLAUDE_CODE_GIT_BASH_PATH to the full path of Git for Windows bin\bash.exe.' }

$previousPath = $env:PATH
try {
    $env:PATH = (Split-Path $bunPath) + ';' + $env:PATH
    Push-Location -LiteralPath $projectDir
    try {
        & $bunPath install --frozen-lockfile
        if ($LASTEXITCODE -ne 0) { throw 'Installing Swarmatrix dependencies failed.' }
        $ecosystemDir = Join-Path $toolsDir 'ecosystem'
        New-Item -ItemType Directory -Path $ecosystemDir -Force | Out-Null
        Copy-Item -LiteralPath (Join-Path $projectDir 'tools\ecosystem\package.json') -Destination $ecosystemDir -Force
        Copy-Item -LiteralPath (Join-Path $projectDir 'tools\ecosystem\bun.lock') -Destination $ecosystemDir -Force
        & $bunPath install --cwd $ecosystemDir --frozen-lockfile
        if ($LASTEXITCODE -ne 0) { throw 'Installing local Seeds and Canopy tools failed.' }
        if (-not $SkipBuild) {
            & $bunPath run build:ui
            if ($LASTEXITCODE -ne 0) { throw 'Building the dashboard failed.' }
        }
    } finally { Pop-Location }
} finally { $env:PATH = $previousPath }

Write-Host 'Setup complete. Sign in to Claude Code, then run:'
Write-Host '.\Start-Windows.ps1 -ProjectPath "C:\path\to\your\git-project"'
