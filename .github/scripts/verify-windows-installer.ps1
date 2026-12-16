param([ValidateSet('package','verify')]$Step)

. "$PSScriptRoot/sign-windows.ps1"

function Assert-Inventory($Root, $Manifest, [string]$Thumbprint, [string]$ExpectedSubject, [switch]$Installed, [string]$Label = 'inventory') {
    if (!$Manifest.PSObject.Properties['nonPeFiles'] -or $null -eq $Manifest.nonPeFiles) {
        throw 'Missing nonPeFiles in manifest'
    }
    $expectedPe = @{}
    foreach ($item in @($Manifest.files)) {
        if (!$Installed -and $item.path -eq $uninstaller) { continue }
        $expectedPe.Add($item.path,$item)
    }
    $expectedNonPe = @{}
    foreach ($item in @($Manifest.nonPeFiles)) {
        $expectedNonPe.Add($item.path,$item)
    }
    $inventoryPath = if ($Label -eq 'inventory') { 'evidence/inventory.txt' } else { "evidence/inventory-$Label.txt" }
    if ($Installed -and (Test-Path -LiteralPath evidence)) {
        Set-Content -LiteralPath $inventoryPath -Value @()
    }
    $base = (Resolve-Path $Root).Path
    foreach ($file in Get-ChildItem -LiteralPath $base -File -Recurse -Force) {
        $name = [IO.Path]::GetRelativePath($base,$file.FullName).Replace('\','/')
        if (Test-PE $file.FullName) {
            $item = $expectedPe[$name]
            if (!$item -or $item.path -cne $name) { throw "Extra PE $name" }
            Assert-Hash $file.FullName $item.sha256
            if ($file.Length -ne $item.size) { throw "Size mismatch for $name" }
            if ($item.upstream) {
                if ($name -notin $upstream) { throw "Disallowed upstream file $name" }
                Assert-Signature $file.FullName -Upstream
            } else {
                Assert-Signature $file.FullName -Thumbprint $Thumbprint -ExpectedSubject $ExpectedSubject
            }
            $expectedPe.Remove($name)
        } else {
            $item = $expectedNonPe[$name]
            if (!$item -or $item.path -cne $name) { throw "Extra file $name" }
            Assert-Hash $file.FullName $item.sha256
            if ($file.Length -ne $item.size) { throw "Size mismatch for $name" }
            $expectedNonPe.Remove($name)
        }
        if ($Installed -and (Test-Path -LiteralPath evidence)) {
            "$($item.sha256)  $name" >> $inventoryPath
        }
    }
    if ($expectedPe.Count) { throw "Missing PE files $($expectedPe.Keys)" }
    if ($expectedNonPe.Count) { throw "Missing non-PE files $($expectedNonPe.Keys)" }
}

function Get-Installs {
    $key = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall'
    if (!(Test-Path -LiteralPath $key)) { return @() }
    Get-ChildItem -LiteralPath $key | Get-ItemProperty |
        Where-Object { $_.PSObject.Properties['DisplayName'] -and $_.DisplayName -like 'Bitcoin Control Center*' }
}

function Get-Shortcuts {
    foreach ($folder in 'DesktopDirectory','Programs') {
        Join-Path ([Environment]::GetFolderPath($folder)) 'Bitcoin Control Center.lnk'
    }
}

function Invoke-Setup($Path, $Arguments) {
    $process = Start-Process -FilePath $Path -ArgumentList $Arguments -Wait -PassThru
    if ($process.ExitCode -ne 0) { throw "$Path exited $($process.ExitCode)" }
}

function Assert-InstallState($Root, $ExpectedVersion) {
    $installs = @(Get-Installs)
    if ($installs.Count -ne 1 -or $installs[0].DisplayVersion -ne $ExpectedVersion -or
        !$installs[0].UninstallString.Contains((Join-Path $Root $uninstaller))) {
        throw "Unexpected uninstall registration (expected version $ExpectedVersion at $Root)"
    }
    $app = Join-Path $Root 'Bitcoin Control Center.exe'
    $shell = New-Object -ComObject WScript.Shell
    foreach ($link in Get-Shortcuts) {
        if (!(Test-Path -LiteralPath $link) -or $shell.CreateShortcut($link).TargetPath -ne $app) {
            throw "Invalid shortcut $link"
        }
    }
}

function Invoke-Uninstall($Root) {
    $remove = Join-Path $Root $uninstaller
    Invoke-Setup $remove "/S /currentuser _?=$Root"
    if (Get-Installs) { throw 'Uninstall registration remains' }
    foreach ($link in Get-Shortcuts) {
        if (Test-Path -LiteralPath $link) { throw "Shortcut remains $link" }
    }
    if (Get-Process -Name 'Bitcoin Control Center','tor' -ErrorAction SilentlyContinue) {
        throw 'Process remains'
    }
    if (Test-Path -LiteralPath $remove) { Remove-Item -LiteralPath $remove }
    if ((Test-Path -LiteralPath $Root) -and (Get-ChildItem -LiteralPath $Root -Recurse -Force -File)) {
        throw 'Installed files remain'
    }
    if (Test-Path -LiteralPath $Root) { Remove-Item -LiteralPath $Root -Recurse -Force }
}

function Get-UnsignedInstaller($Root, $ExpectedSha) {
    $report = Get-Content -Raw "$Root/win.json" | ConvertFrom-Json
    if ($report.sourceCommit -cne $env:GITHUB_SHA -or $report.file -cnotmatch '^Bitcoin-Control-Center-v\d+\.\d+\.\d+_\d+-win-x64\.exe$') {
        throw 'Invalid unsigned installer identity'
    }
    $file = Join-Path $Root $report.file
    Assert-Hash $file $ExpectedSha
    Assert-Hash $file $report.sha256
    $sigStatus = (Get-AuthenticodeSignature -LiteralPath $file).Status
    if ($sigStatus -ne 'NotSigned') {
        throw "Expected unsigned baseline installer (NotSigned), got $sigStatus"
    }
    return $file
}

function Invoke-UpgradeLane($Name, $BaselineInstaller, $BaselineVersion, $TargetInstaller, $TargetVersion, $Root, $Manifest, $InnerThumbprint, $InnerSubject, [scriptblock]$AssertBaseline) {
    Write-Host "Running upgrade lane: $Name ($BaselineVersion -> $TargetVersion)"
    if ((Test-Path -LiteralPath $Root) -or (Get-Installs)) {
        throw "Expected clean state before upgrade lane $Name"
    }
    $markerDir = Join-Path $env:APPDATA 'desktop\data'
    New-Item -ItemType Directory -Path $markerDir -Force | Out-Null
    $markerPath = Join-Path $markerDir 'upgrade-marker.txt'
    $markerValue = "bcc-upgrade-marker-$Name-$([guid]::NewGuid())"
    $utf8NoBom = [Text.UTF8Encoding]::new($false)
    try {
        Invoke-Setup $BaselineInstaller "/S /currentuser /D=$Root"
        Assert-InstallState $Root $BaselineVersion
        if ($AssertBaseline) { & $AssertBaseline $Root }
        [IO.File]::WriteAllText($markerPath, $markerValue, $utf8NoBom)
        Invoke-Setup $TargetInstaller "/S /currentuser /D=$Root"
        Assert-InstallState $Root $TargetVersion
        if (!(Test-Path -LiteralPath $markerPath) -or [IO.File]::ReadAllText($markerPath, $utf8NoBom) -cne $markerValue) {
            throw "Data marker lost during upgrade lane $Name"
        }
        Assert-Inventory $Root $Manifest -Thumbprint $InnerThumbprint -ExpectedSubject $InnerSubject -Installed -Label "upgrade-$Name"
        Invoke-Uninstall $Root
    } finally {
        Remove-Item -LiteralPath $markerPath -Force -ErrorAction SilentlyContinue
    }
    return @{
        lane = $Name
        baselineVersion = $BaselineVersion
        targetVersion = $TargetVersion
        markerPreserved = $true
        passed = $true
    }
}

function Test-Installer {
    $installer = Get-Installer input
    if ($env:INSTALLER_THUMBPRINT -notmatch '^[a-f0-9]{40}$' -or
        (Get-CertThumbprint input/installer.cer) -ne $env:INSTALLER_THUMBPRINT) {
        throw 'Wrong test certificate identity'
    }
    $installerSubject = if ($env:EXPECTED_PUBLISHER_SUBJECT) { $env:EXPECTED_PUBLISHER_SUBJECT } else { Get-CertSubject input/installer.cer }
    Trust-PublicKey input/installer.cer
    Assert-Signature $installer -Thumbprint $env:INSTALLER_THUMBPRINT -ExpectedSubject $installerSubject
    $version = $manifest.releaseVersion.Split(':')[0]
    $root = Join-Path $env:RUNNER_TEMP 'Fresh install with spaces'
    if ((Test-Path -LiteralPath $root) -or (Get-Installs)) { throw 'Expected a fresh runner' }
    Invoke-Setup $installer "/S /currentuser /D=$root"
    Assert-InstallState $root $version
    Assert-Inventory $root $manifest -Thumbprint $inner -ExpectedSubject $innerSubject -Installed
    $app = Join-Path $root 'Bitcoin Control Center.exe'
    $env:ELECTRON_RUN_AS_NODE = '1'
    & $app desktop/scripts/smoke.mjs (Join-Path $root resources) | Out-Host
    if ($LASTEXITCODE -ne 0) { throw 'Installed runtime smoke failed' }
    Remove-Item Env:ELECTRON_RUN_AS_NODE
    Invoke-Uninstall $root

    $fixture = 'upgrade-fixture/Bitcoin-Control-Center-upgrade-fixture-0.0.1-win-x64.exe'
    Assert-Hash $fixture $env:UPGRADE_FIXTURE_SHA256
    $sameVersionFixture = 'same-version-fixture/Bitcoin-Control-Center-same-version-fixture-win-x64.exe'
    Assert-Hash $sameVersionFixture $env:SAME_VERSION_FIXTURE_SHA256
    $expectedLicense = @($manifest.nonPeFiles | Where-Object { $_.path -ceq 'LICENSE.electron.txt' })
    if ($expectedLicense.Count -ne 1) { throw 'Missing LICENSE.electron.txt in manifest nonPeFiles' }
    $expectedLicenseHash = $expectedLicense[0].sha256
    $unsignedInstaller = Get-UnsignedInstaller unsigned-input $env:UNSIGNED_INSTALLER_SHA256

    $assertSameVersionBaseline = {
        param($InstallRoot)
        $licensePath = Join-Path $InstallRoot 'LICENSE.electron.txt'
        if (!(Test-Path -LiteralPath $licensePath)) {
            throw 'Missing LICENSE.electron.txt in same-version baseline install'
        }
        $lines = @(Get-Content -LiteralPath $licensePath | Where-Object { $_ -ne '' })
        $lastLine = if ($lines.Count -gt 0) { $lines[-1].Trim() } else { '' }
        $actualHash = (Get-FileHash -LiteralPath $licensePath).Hash.ToLowerInvariant()
        if ($lines.Count -lt 2 -or $lastLine -cne 'same-version-baseline-revision' -or $actualHash -ceq $expectedLicenseHash) {
            throw 'Same-version baseline payload is not distinguishable from target'
        }
    }

    $lanes = @(
        (Invoke-UpgradeLane 'synthetic' $fixture '0.0.1' $installer $version (Join-Path $env:RUNNER_TEMP 'Upgrade synthetic with spaces') $manifest $inner $innerSubject $null)
        (Invoke-UpgradeLane 'same-version' $sameVersionFixture $version $installer $version (Join-Path $env:RUNNER_TEMP 'Upgrade same version with spaces') $manifest $inner $innerSubject $assertSameVersionBaseline)
        (Invoke-UpgradeLane 'unsigned-to-signed' $unsignedInstaller $version $installer $version (Join-Path $env:RUNNER_TEMP 'Upgrade unsigned with spaces') $manifest $inner $innerSubject $null)
    )
    $result.upgrades = $lanes
}

if ($MyInvocation.InvocationName -eq '.') { return }
if (!$Step) { throw 'Expected -Step package or verify' }
if ((git rev-parse HEAD) -cne $env:GITHUB_SHA) { throw 'Expected workflow commit' }
New-Item -ItemType Directory -Path evidence -Force | Out-Null
Start-Transcript -Path evidence/verification.log
$result = @{step=$Step; source=$env:GITHUB_SHA; passed=$false; upgrades=@()}
try {
    $signed = 'desktop/release/signed'
    Expand-Bundle handoff/signed.tar $env:SIGNED_SHA256 $signed
    $manifest = Read-Bundle $signed -Signed
    Assert-Hash desktop/package-lock.json $manifest.lockSha256
    Copy-Item "$signed/manifest.json" evidence/
    Trust-PublicKey "$signed/inner.cer"
    $inner = Get-CertThumbprint "$signed/inner.cer"
    if (!$inner) { throw 'Missing inner certificate identity' }
    $innerSubject = if ($env:EXPECTED_PUBLISHER_SUBJECT) { $env:EXPECTED_PUBLISHER_SUBJECT } else { Get-CertSubject "$signed/inner.cer" }
    if ($Step -eq 'package') {
        $tree = 'desktop/release/win-unpacked'
        Expand-Bundle handoff/unpacked.tar $env:UNPACKED_SHA256 $tree
        foreach ($item in @($manifest.files)) {
            $source = Join-Path $signed $item.path
            if ($item.path -eq $uninstaller) {
                Assert-Signature $source -Thumbprint $inner -ExpectedSubject $innerSubject
            } else {
                Copy-Item -LiteralPath $source -Destination (Join-Path $tree $item.path) -Force
            }
        }
        Assert-Inventory $tree $manifest -Thumbprint $inner -ExpectedSubject $innerSubject
        "BCC_UNSIGNED_ELEVATE=$($manifest.unsignedElevateSha256)" >> $env:GITHUB_ENV
        "BCC_SIGNED_ELEVATE=$((Get-FileHash "$signed/resources/elevate.exe").Hash.ToLowerInvariant())" >> $env:GITHUB_ENV
        "BCC_SIGNED_UNINSTALLER=$((Get-FileHash "$signed/$uninstaller").Hash.ToLowerInvariant())" >> $env:GITHUB_ENV
    } else {
        Test-Installer
    }
    $result.passed = $true
} finally {
    $result | ConvertTo-Json -Depth 5 | Set-Content evidence/result.json
    "Windows $Step passed = $($result.passed)" >> $env:GITHUB_STEP_SUMMARY
    if ($result.upgrades.Count -gt 0) {
        foreach ($lane in $result.upgrades) {
            "- Upgrade lane ``$($lane.lane)`` ($($lane.baselineVersion) -> $($lane.targetVersion)): markerPreserved=$($lane.markerPreserved), passed=$($lane.passed)" >> $env:GITHUB_STEP_SUMMARY
        }
    }
    Stop-Transcript
}
