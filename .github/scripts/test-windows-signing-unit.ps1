$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest

. "$PSScriptRoot/verify-windows-installer.ps1"

$tmpDir = Join-Path ([IO.Path]::GetTempPath()) "win-sign-unit-$([guid]::NewGuid())"
New-Item -ItemType Directory -Path $tmpDir -Force | Out-Null

$savedEnv = @{}
$envKeys = @(
    'GITHUB_OUTPUT'
    'INSTALLER_ARTIFACT_ID'
    'INSTALLER_SHA256'
    'GITHUB_REPOSITORY'
    'RUNNER_TEMP'
    'PATH'
    'AZURE_TENANT_ID'
    'AZURE_CLIENT_ID'
    'AZURE_SUBSCRIPTION_ID'
    'AZURE_SIGNING_ENDPOINT'
    'AZURE_SIGNING_ACCOUNT'
    'AZURE_SIGNING_PROFILE'
    'WINDOWS_SIGNING_PUBLISHER_SUBJECT'
    'REQUIRE_PUBLISHER_SIGNING'
)
foreach ($key in $envKeys) {
    $savedEnv[$key] = [Environment]::GetEnvironmentVariable($key)
}

function Write-FakeGh([string]$BinDir, [string]$Mode, [string]$JsonFile = '', [string]$DownloadDirFile = '') {
    if ($IsWindows) {
        $shim = Join-Path $BinDir 'gh.cmd'
        switch ($Mode) {
            'fail-api' {
                @('@echo off', 'echo api error 1>&2', 'exit /b 1') | Set-Content -LiteralPath $shim -Encoding ascii
            }
            'fail-download' {
                @(
                    '@echo off'
                    'if "%~1"=="api" ('
                    "  type `"$JsonFile`""
                    '  exit /b 0'
                    ')'
                    'echo download failed 1>&2'
                    'exit /b 1'
                ) | Set-Content -LiteralPath $shim -Encoding ascii
            }
            'corrupt-download' {
                @(
                    '@echo off'
                    'if "%~1"=="api" ('
                    "  type `"$JsonFile`""
                    '  exit /b 0'
                    ')'
                    'setlocal enabledelayedexpansion'
                    'set "DIR="'
                    ':loop'
                    'if "%~1"=="" goto done'
                    'if "%~1"=="--dir" (set "DIR=%~2" & shift & shift & goto loop)'
                    'shift'
                    'goto loop'
                    ':done'
                    'echo corrupted-bytes> "%DIR%\Bitcoin-Control-Center-v1.5.0_0-win-x64.exe"'
                    'echo 0000000000000000000000000000000000000000000000000000000000000000  Bitcoin-Control-Center-v1.5.0_0-win-x64.exe> "%DIR%\SHA256SUMS"'
                    'exit /b 0'
                ) | Set-Content -LiteralPath $shim -Encoding ascii
            }
        }
    } else {
        $shim = Join-Path $BinDir 'gh'
        switch ($Mode) {
            'fail-api' {
                @('#!/bin/sh', 'echo api error >&2', 'exit 1') | Set-Content -LiteralPath $shim -Encoding ascii
            }
            'fail-download' {
                @(
                    '#!/bin/sh'
                    'if [ "$1" = "api" ]; then'
                    "  cat '$JsonFile'"
                    '  exit 0'
                    'fi'
                    'echo download failed >&2'
                    'exit 1'
                ) | Set-Content -LiteralPath $shim -Encoding ascii
            }
            'corrupt-download' {
                @(
                    '#!/bin/sh'
                    'if [ "$1" = "api" ]; then'
                    "  cat '$JsonFile'"
                    '  exit 0'
                    'fi'
                    'DIR=""'
                    'while [ $# -gt 0 ]; do'
                    '  if [ "$1" = "--dir" ]; then DIR="$2"; shift 2; continue; fi'
                    '  shift'
                    'done'
                    'printf "corrupted-bytes" > "$DIR/Bitcoin-Control-Center-v1.5.0_0-win-x64.exe"'
                    'printf "%s  %s\n" "0000000000000000000000000000000000000000000000000000000000000000" "Bitcoin-Control-Center-v1.5.0_0-win-x64.exe" > "$DIR/SHA256SUMS"'
                    'exit 0'
                ) | Set-Content -LiteralPath $shim -Encoding ascii
            }
        }
        chmod +x $shim
    }
}

try {
    # 1. Verify success/output path (populated env vars)
    $outFile = Join-Path $tmpDir 'github_output.txt'
    $env:GITHUB_OUTPUT = $outFile
    $env:INSTALLER_ARTIFACT_ID = '123456789'
    $env:INSTALLER_SHA256 = ('a' * 64)
    Write-VerifyOutputs 'Azure Artifact Signing' 'CN=Rehearsal-Unit, C=US' ('b' * 64)
    $expectedPopulated = @(
        'artifact-id=123456789'
        ('sha256=' + ('a' * 64))
        'signing-mode=Azure Artifact Signing'
        'publisher=CN=Rehearsal-Unit, C=US'
        ('report-sha256=' + ('b' * 64))
    )
    $actualPopulated = @(Get-Content -LiteralPath $outFile)
    if (($actualPopulated -join "`n") -cne ($expectedPopulated -join "`n")) {
        throw "Populated GITHUB_OUTPUT mismatch: $($actualPopulated -join '; ')"
    }
    Write-Host 'PASS Write-VerifyOutputs (populated)'

    # 2. Verify success/output path (unset env vars default to empty strings)
    Remove-Item -LiteralPath $outFile
    [Environment]::SetEnvironmentVariable('INSTALLER_ARTIFACT_ID', $null)
    [Environment]::SetEnvironmentVariable('INSTALLER_SHA256', $null)
    Write-VerifyOutputs 'no publisher signing configured' '' ('c' * 64)
    $expectedEmpty = @(
        'artifact-id='
        'sha256='
        'signing-mode=no publisher signing configured'
        'publisher='
        ('report-sha256=' + ('c' * 64))
    )
    $actualEmpty = @(Get-Content -LiteralPath $outFile)
    if (($actualEmpty -join "`n") -cne ($expectedEmpty -join "`n")) {
        throw "Empty GITHUB_OUTPUT mismatch: $($actualEmpty -join '; ')"
    }
    Write-Host 'PASS Write-VerifyOutputs (empty defaults)'

    # 3. Previous-published-release upgrade lane: query failure, download failure, checksum mismatch
    $binDir = Join-Path $tmpDir 'bin'
    New-Item -ItemType Directory -Path $binDir -Force | Out-Null
    $jsonFile = Join-Path $tmpDir 'releases.json'
    @'
[
  {
    "tag_name": "v1.5.0_0",
    "draft": false,
    "prerelease": false,
    "assets": [
      { "name": "Bitcoin-Control-Center-v1.5.0_0-win-x64.exe" },
      { "name": "SHA256SUMS" }
    ]
  }
]
'@ | Set-Content -LiteralPath $jsonFile -Encoding utf8

    $env:PATH = "$binDir$([IO.Path]::PathSeparator)$($savedEnv['PATH'])"
    $env:GITHUB_REPOSITORY = 'hoseki-inc/bitcoin-control-center'
    $env:RUNNER_TEMP = $tmpDir

    Write-FakeGh $binDir 'fail-api'
    $resQuery = Invoke-PreviousReleaseUpgradeLane 'target.exe' '1.5.1' $null '' '' 'unsigned'
    if ($resQuery.status -ne 'upgrade baseline missing' -or !$resQuery.skipped -or $global:LASTEXITCODE -ne 0) {
        throw "Failed gh api query did not skip cleanly (LASTEXITCODE=$global:LASTEXITCODE)"
    }
    Write-Host 'PASS Invoke-PreviousReleaseUpgradeLane (failed query -> skipped, global:LASTEXITCODE=0)'

    Write-FakeGh $binDir 'fail-download' $jsonFile
    $resDownload = Invoke-PreviousReleaseUpgradeLane 'target.exe' '1.5.1' $null '' '' 'unsigned'
    if ($resDownload.status -ne 'upgrade baseline missing' -or !$resDownload.skipped -or $global:LASTEXITCODE -ne 0) {
        throw "Failed gh download did not skip cleanly (LASTEXITCODE=$global:LASTEXITCODE)"
    }
    Write-Host 'PASS Invoke-PreviousReleaseUpgradeLane (failed download -> skipped, global:LASTEXITCODE=0)'

    Write-FakeGh $binDir 'corrupt-download' $jsonFile
    $threwChecksum = $false
    try {
        [void](Invoke-PreviousReleaseUpgradeLane 'target.exe' '1.5.1' $null '' '' 'unsigned')
    } catch {
        $threwChecksum = $_.Exception.Message -match 'Hash mismatch'
    }
    if (!$threwChecksum) {
        throw 'Previous release checksum mismatch did not throw fatally'
    }
    Write-Host 'PASS Invoke-PreviousReleaseUpgradeLane (checksum mismatch throws fatally)'
} finally {
    foreach ($key in $envKeys) {
        [Environment]::SetEnvironmentVariable($key, $savedEnv[$key])
    }
    Remove-Item -LiteralPath $tmpDir -Recurse -Force -ErrorAction SilentlyContinue
}
exit $global:LASTEXITCODE
