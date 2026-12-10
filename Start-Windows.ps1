[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)][string]$ProjectPath,
    [ValidateRange(1, 65535)][int]$Port = 7321
)
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest

# Windows PowerShell 5.1 turns a native command's redirected stderr into a terminating
# error under 'Stop'. Run git with 'Continue' and judge it by its exit code instead.
function Test-GitCommand([string[]]$Arguments) {
    $previous = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    try {
        & git @Arguments *> $null
        return ($LASTEXITCODE -eq 0)
    } finally { $ErrorActionPreference = $previous }
}

function Confirm-Choice([string]$Question) {
    $answer = Read-Host "$Question [Y/n]"
    return ($answer -notmatch '^\s*(n|no)\s*$')
}

if (-not (Get-Command git.exe -ErrorAction SilentlyContinue)) {
    throw 'Install Git for Windows, including Git Bash, then reopen this window.'
}

if (-not (Test-Path -LiteralPath $ProjectPath)) {
    if (-not (Confirm-Choice "$ProjectPath does not exist. Create it as a new local project?")) {
        throw 'Choose an existing project folder, or allow the launcher to create it.'
    }
    New-Item -ItemType Directory -Path $ProjectPath -Force | Out-Null
}
$targetProject = (Resolve-Path -LiteralPath $ProjectPath).Path

# Agents get a worktree copy of the project, so it must not contain Swarmatrix itself.
$installDir = [IO.Path]::GetFullPath($PSScriptRoot).TrimEnd('\') + '\'
$projectDir = [IO.Path]::GetFullPath($targetProject).TrimEnd('\') + '\'
if ($installDir.StartsWith($projectDir, [StringComparison]::OrdinalIgnoreCase) -or
    $projectDir.StartsWith($installDir, [StringComparison]::OrdinalIgnoreCase)) {
    throw "Choose a separate project folder. $targetProject overlaps the Swarmatrix install at $PSScriptRoot."
}

$bunCommand = Get-Command bun.exe -ErrorAction SilentlyContinue
$bunPath = if ($bunCommand) { $bunCommand.Source } else { Join-Path $PSScriptRoot '.tools\bun\bun-windows-x64\bun.exe' }
if (-not (Test-Path -LiteralPath $bunPath)) { throw 'Run .\Setup-Windows.ps1 first.' }
if (-not (Test-Path -LiteralPath (Join-Path $PSScriptRoot 'ui\dist\index.html'))) { throw 'Run .\Setup-Windows.ps1 to build the dashboard first.' }

$previousPath = $env:PATH
try {
    $env:PATH = @(
        (Split-Path $bunPath),
        (Join-Path $PSScriptRoot 'bin'),
        (Join-Path $PSScriptRoot 'node_modules\.bin'),
        (Join-Path $PSScriptRoot '.tools\ecosystem\node_modules\.bin'),
        $previousPath
    ) -join ';'
    Push-Location -LiteralPath $targetProject
    try {
        # Each agent works in its own Git worktree and branch, so the project needs a
        # repository. A local one is enough; nothing is pushed anywhere.
        $createdRepository = $false
        if (-not (Test-GitCommand @('rev-parse', '--is-inside-work-tree'))) {
            Write-Host "$targetProject is not a Git repository. Swarmatrix needs one to give each agent its own branch."
            if (-not (Confirm-Choice 'Create a local Git repository here?')) {
                throw 'ProjectPath must be a Git repository with at least one commit.'
            }
            if (-not (Test-GitCommand @('init', '-b', 'main'))) { throw 'git init failed.' }
            $createdRepository = $true
        }

        # Agents commit their work, and every commit fails without a Git identity.
        $identity = @{ 'user.name' = 'Swarmatrix'; 'user.email' = 'swarmatrix@localhost' }
        foreach ($key in 'user.name', 'user.email') {
            if (-not (Test-GitCommand @('config', $key))) {
                if (-not (Test-GitCommand @('config', $key, $identity[$key]))) { throw "Setting git $key failed." }
                Write-Host "No git $key is configured; this repository will use '$($identity[$key])'. Change it with: git config $key `"...`""
            }
        }

        if (-not (Test-GitCommand @('rev-parse', '--verify', 'HEAD'))) {
            if (-not $createdRepository) {
                throw 'ProjectPath must be a Git repository with at least one commit. Commit your project first.'
            }
            # Worktrees branch from HEAD, so a new repository needs a first commit.
            if (-not (Test-GitCommand @('commit', '--allow-empty', '-m', 'Initial commit'))) { throw 'Creating the first commit failed.' }
            Write-Host "Created a local Git repository in $targetProject."
        }

        $entryPoint = Join-Path $PSScriptRoot 'src\index.ts'
        if (-not (Test-Path -LiteralPath (Join-Path $targetProject '.overstory\config.yaml'))) {
            & $bunPath $entryPoint init --yes --tools mulch,seeds,canopy
            if ($LASTEXITCODE -ne 0) { throw 'Project initialization failed.' }
        }
        Write-Host "Open http://127.0.0.1:$Port and start a coordinator in the dashboard (Coordinator tab, type /start)."
        Write-Host 'Watch every agent on the Live tab. Keep this window open while the swarm is running; press Ctrl+C to stop.'
        Write-Host "Closing it is safe: the next start resumes the coordinator. To run ov yourself: & '$(Join-Path $PSScriptRoot 'bin\ov.cmd')' status"
        & $bunPath $entryPoint serve --host 127.0.0.1 --port $Port
        if ($LASTEXITCODE -ne 0) { throw "Swarmatrix exited with code $LASTEXITCODE." }
    } finally { Pop-Location }
} finally { $env:PATH = $previousPath }
