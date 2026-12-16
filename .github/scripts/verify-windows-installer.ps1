param([Parameter(Mandatory)][ValidateSet('package','verify')]$Step)

. "$PSScriptRoot/sign-windows.ps1"

function Assert-Inventory($Root, $Manifest, $Thumbprint, [switch]$Installed) {
    $expected = @{}
    foreach ($item in $Manifest.files) {
        if (!$Installed -and $item.path -eq $uninstaller) { continue }
        $expected.Add($item.path,$item)
    }
    $base = (Resolve-Path $Root).Path
    foreach ($file in Get-ChildItem -LiteralPath $base -File -Recurse -Force) {
        if (!(Test-PE $file.FullName)) { continue }
        $name = [IO.Path]::GetRelativePath($base,$file.FullName).Replace('\','/')
        $item = $expected[$name]
        if (!$item -or $item.path -cne $name) { throw "Extra PE $name" }
        Assert-Hash $file.FullName $item.sha256
        if ($item.upstream) {
            if ($name -notin $upstream) { throw "Disallowed upstream file $name" }
            Assert-Signature $file.FullName $null
        } else {
            Assert-Signature $file.FullName $Thumbprint
        }
        $expected.Remove($name)
        if ($Installed) { "$($item.sha256)  $name" >> evidence/inventory.txt }
    }
    if ($expected.Count) { throw "Missing PE files $($expected.Keys)" }
}

function Get-Installs {
    $key = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall'
    if (!(Test-Path -LiteralPath $key)) { return @() }
    Get-ChildItem -LiteralPath $key | Get-ItemProperty |
        Where-Object { $_.PSObject.Properties['DisplayName'] -and $_.DisplayName -like 'Bitcoin Control Center*' }
}

function Invoke-Setup($Path, $Arguments) {
    $process = Start-Process -FilePath $Path -ArgumentList $Arguments -Wait -PassThru
    if ($process.ExitCode -ne 0) { throw "$Path exited $($process.ExitCode)" }
}

function Test-Installer {
    $installer = Get-Installer input
    if ($env:INSTALLER_THUMBPRINT -notmatch '^[a-f0-9]{40}$' -or
        (Get-CertThumbprint input/installer.cer) -ne $env:INSTALLER_THUMBPRINT) { throw 'Wrong test certificate identity' }
    Trust-PublicKey input/installer.cer
    Assert-Signature $installer $env:INSTALLER_THUMBPRINT
    $version = $manifest.releaseVersion.Split(':')[0]
    $root = Join-Path $env:RUNNER_TEMP 'Fresh install with spaces'
    $shortcuts = foreach ($folder in 'DesktopDirectory','Programs') {
        Join-Path ([Environment]::GetFolderPath($folder)) 'Bitcoin Control Center.lnk'
    }
    if ((Test-Path $root) -or (Get-Installs)) { throw 'Expected a fresh runner' }
    Invoke-Setup $installer "/S /currentuser /D=$root"
    $installs = @(Get-Installs)
    if ($installs.Count -ne 1 -or $installs[0].DisplayVersion -ne $version -or
        !$installs[0].UninstallString.Contains((Join-Path $root $uninstaller))) { throw 'Unexpected uninstall registration' }
    $app = Join-Path $root 'Bitcoin Control Center.exe'
    $shell = New-Object -ComObject WScript.Shell
    foreach ($link in $shortcuts) {
        if (!(Test-Path $link) -or $shell.CreateShortcut($link).TargetPath -ne $app) { throw "Invalid shortcut $link" }
    }
    Assert-Inventory $root $manifest $inner -Installed
    $env:ELECTRON_RUN_AS_NODE = '1'
    & $app desktop/scripts/smoke.mjs (Join-Path $root resources) | Out-Host
    if ($LASTEXITCODE -ne 0) { throw 'Installed runtime smoke failed' }
    Remove-Item Env:ELECTRON_RUN_AS_NODE
    $remove = Join-Path $root $uninstaller
    Invoke-Setup $remove "/S /currentuser _?=$root"
    if (Get-Installs) { throw 'Uninstall registration remains' }
    foreach ($link in $shortcuts) { if (Test-Path $link) { throw "Shortcut remains $link" } }
    if (Get-Process -Name 'Bitcoin Control Center','tor' -ErrorAction SilentlyContinue) { throw 'Process remains' }
    if (Test-Path $remove) { Remove-Item -LiteralPath $remove }
    if ((Test-Path $root) -and (Get-ChildItem $root -Recurse -Force -File)) { throw 'Installed files remain' }
}

if ((git rev-parse HEAD) -cne $env:GITHUB_SHA) { throw 'Expected workflow commit' }
New-Item -ItemType Directory -Path evidence | Out-Null
Start-Transcript -Path evidence/verification.log
$result = @{step=$Step; source=$env:GITHUB_SHA; passed=$false}
try {
    $signed = 'desktop/release/signed'
    Expand-Bundle handoff/signed.tar $env:SIGNED_SHA256 $signed
    $manifest = Read-Bundle $signed -Signed
    Assert-Hash desktop/package-lock.json $manifest.lockSha256
    Copy-Item "$signed/manifest.json" evidence/
    Trust-PublicKey "$signed/inner.cer"
    $inner = Get-CertThumbprint "$signed/inner.cer"
    if (!$inner) { throw 'Missing inner certificate identity' }
    if ($Step -eq 'package') {
        $tree = 'desktop/release/win-unpacked'
        Expand-Bundle handoff/unpacked.tar $env:UNPACKED_SHA256 $tree
        foreach ($item in $manifest.files) {
            $source = Join-Path $signed $item.path
            if ($item.path -eq $uninstaller) { Assert-Signature $source $inner }
            else { Copy-Item -LiteralPath $source -Destination (Join-Path $tree $item.path) -Force }
        }
        Assert-Inventory $tree $manifest $inner
        "BCC_UNSIGNED_ELEVATE=$($manifest.unsignedElevateSha256)" >> $env:GITHUB_ENV
        "BCC_SIGNED_ELEVATE=$((Get-FileHash "$signed/resources/elevate.exe").Hash.ToLowerInvariant())" >> $env:GITHUB_ENV
        "BCC_SIGNED_UNINSTALLER=$((Get-FileHash "$signed/$uninstaller").Hash.ToLowerInvariant())" >> $env:GITHUB_ENV
    } else {
        Test-Installer
    }
    $result.passed = $true
} finally {
    $result | ConvertTo-Json | Set-Content evidence/result.json
    "Windows $Step passed = $($result.passed)" >> $env:GITHUB_STEP_SUMMARY
    Stop-Transcript
}
