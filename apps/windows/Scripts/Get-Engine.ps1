<#
.SYNOPSIS
Puts the seyali engine next to the Windows app: SeyaliAgent\Engine\win-x64\seyali.exe and win-arm64\seyali.exe.

.DESCRIPTION
Uses dist\seyali\cli\windows-<cpu>\seyali.exe when `make cli TARGET=windows-<cpu>` already built it. Otherwise it builds
the engine with Bun from vendor\opencode\packages\cli, with the same settings as the Makefile, and copies it there too.
Bun cross-compiles, so an x64 PC builds the arm64 engine as well.

.EXAMPLE
pwsh -File apps\windows\Scripts\Get-Engine.ps1
pwsh -File apps\windows\Scripts\Get-Engine.ps1 -Cpu x64 -Rebuild -Version 0.2.0
#>
param(
    [ValidateSet("x64", "arm64", "all")] [string] $Cpu = "all",
    [string] $Version = "0.1.0",
    [string] $ModelHosts = "*.internal.paraframes.org",
    [string] $GatewayOrigin = "https://ai.internal.paraframes.org",
    [switch] $Rebuild
)

$ErrorActionPreference = "Stop"
$repo = (Resolve-Path (Join-Path $PSScriptRoot "..\..\..")).Path
$cpus = if ($Cpu -eq "all") { @("x64", "arm64") } else { @($Cpu) }
$installed = $false

foreach ($arch in $cpus) {
    $target = "windows-$arch"
    $built = Join-Path $repo "dist\seyali\cli\$target\seyali.exe"
    if ($Rebuild -or -not (Test-Path $built)) {
        if (-not (Get-Command bun -ErrorAction SilentlyContinue)) {
            throw "Bun is not installed, and $built does not exist. Install Bun 1.4.4 (https://bun.sh), or run 'make cli TARGET=$target' in Git Bash."
        }
        if (-not $installed) {
            Push-Location (Join-Path $repo "vendor\opencode")
            try { bun install --frozen-lockfile; if ($LASTEXITCODE -ne 0) { throw "bun install failed" } } finally { Pop-Location }
            $installed = $true
        }
        Push-Location (Join-Path $repo "vendor\opencode\packages\cli")
        try {
            $env:OPENCODE_VERSION = $Version
            $env:SEYALI_MODEL_HOSTS = $ModelHosts
            $env:SEYALI_GATEWAY_ORIGIN = $GatewayOrigin
            $env:OPENCODE_TARGET = $target
            bun run script/build.ts
            if ($LASTEXITCODE -ne 0) { throw "The engine build for $target failed." }
        } finally {
            Pop-Location
        }
        $output = Join-Path $repo "vendor\opencode\packages\cli\dist\cli-$target\bin\seyali.exe"
        New-Item -ItemType Directory -Force (Split-Path $built) | Out-Null
        Copy-Item $output $built -Force
    }
    $destination = Join-Path $repo "apps\windows\SeyaliAgent\Engine\win-$arch"
    New-Item -ItemType Directory -Force $destination | Out-Null
    Copy-Item $built (Join-Path $destination "seyali.exe") -Force
    $hash = (Get-FileHash $built -Algorithm SHA256).Hash.ToLowerInvariant()
    Write-Host "Engine for win-${arch}: $destination\seyali.exe (sha256 $hash)"
    $native = if ([System.Runtime.InteropServices.RuntimeInformation]::OSArchitecture -eq "Arm64") { "arm64" } else { "x64" }
    if ($arch -eq $native) {
        $reported = & (Join-Path $destination "seyali.exe") --version
        Write-Host "It reports: $reported"
    }
}
