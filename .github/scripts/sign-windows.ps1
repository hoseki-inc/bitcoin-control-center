param([ValidateSet('test')]$Mode, [ValidateSet('inner','installer')]$Target)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
$tool = "${env:ProgramFiles(x86)}\Windows Kits\10\bin\10.0.26100.0\x64\signtool.exe"
$uninstaller = 'Uninstall Bitcoin Control Center.exe'
$upstream = 'd3dcompiler_47.dll','dxcompiler.dll','dxil.dll'

function Assert-Hash($Path, $Expected) {
    if ($Expected -notmatch '^[a-f0-9]{64}$' -or (Get-FileHash -LiteralPath $Path).Hash -ne $Expected) {
        throw "Hash mismatch for $Path"
    }
}

function Expand-Bundle($Path, $Expected, $Destination) {
    Assert-Hash $Path $Expected
    $root = (New-Item -ItemType Directory -Path $Destination).FullName
    $seen = [Collections.Generic.HashSet[string]]::new([StringComparer]::OrdinalIgnoreCase)
    $reader = [System.Formats.Tar.TarReader]::new([IO.File]::OpenRead((Resolve-Path $Path).Path))
    try {
        while ($entry = $reader.GetNextEntry()) {
            $name = $entry.Name.TrimEnd('/')
            foreach ($part in $name.Split('/')) {
                if (!$part -or $part -match '[<>:"\\|?*\x00-\x1f]|[. ]$|^(con|prn|aux|nul|com\d|lpt\d)(\.|$)') {
                    throw "Unsafe tar path $name"
                }
            }
            if (!$seen.Add($name)) { throw "Duplicate tar path $name" }
            $file = Join-Path $root $name
            if ($entry.EntryType -eq 'Directory') {
                [void][IO.Directory]::CreateDirectory($file)
            } elseif ($entry.EntryType -in 'RegularFile','V7RegularFile') {
                [void][IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($file))
                $entry.ExtractToFile($file, $false)
            } else { throw "Unexpected tar entry $name" }
        }
    } finally { $reader.Dispose() }
}

function Read-Bundle($Root, [switch]$Signed) {
    $manifest = Get-Content -Raw "$Root/manifest.json" | ConvertFrom-Json
    if ($manifest.unsignedElevateSha256 -cnotmatch '\A[a-f0-9]{64}\z' -or
        $manifest.schema -ne 1 -or $manifest.sourceCommit -cne $env:GITHUB_SHA -or
        $manifest.builder -ne '26.18.0' -or $manifest.releaseVersion -notmatch '^\d+\.\d+\.\d+:\d+$') {
        throw 'Wrong build identity'
    }
    $expected = @{'manifest.json' = $true}
    if ($Signed) { $expected.Add('inner.cer',$true) }
    foreach ($item in $manifest.files) {
        $expected.Add($item.path,$true)
    }
    $actual = @(Get-ChildItem -LiteralPath $Root -Recurse -Force -File)
    if ($actual.Count -ne $expected.Count) { throw 'Bundle file count mismatch' }
    $base = (Resolve-Path $Root).Path
    foreach ($file in $actual) {
        $name = [IO.Path]::GetRelativePath($base,$file.FullName).Replace('\','/')
        if (!$expected.ContainsKey($name)) { throw "Unlisted file $name" }
    }
    foreach ($item in $manifest.files) {
        $file = Join-Path $Root $item.path
        Assert-Hash $file $item.sha256
        if ((Get-Item -LiteralPath $file).Length -ne $item.size -or !(Test-PE $file)) { throw "Invalid PE $file" }
    }
    foreach ($name in $uninstaller,'resources/elevate.exe','Bitcoin Control Center.exe','resources/tor/tor.exe','resources/app.asar.unpacked/node_modules/@libsql/win32-x64-msvc/index.node') {
        if (!$expected.ContainsKey($name)) { throw "Missing $name" }
    }
    foreach ($directory in Get-ChildItem -LiteralPath $Root -Recurse -Force -Directory) {
        $prefix = [IO.Path]::GetRelativePath($base,$directory.FullName).Replace('\','/') + '/'
        if (!($expected.Keys.Where({ $_.StartsWith($prefix,[StringComparison]::Ordinal) }))) { throw "Unlisted directory $prefix" }
    }
    if (!$Signed) { Assert-Hash "$Root/resources/elevate.exe" $manifest.unsignedElevateSha256 }
    return $manifest
}

function Test-PE($Path) {
    $reader = [IO.BinaryReader]::new([IO.File]::OpenRead((Resolve-Path -LiteralPath $Path).Path))
    try {
        if ($reader.BaseStream.Length -lt 64 -or $reader.ReadUInt16() -ne 0x5a4d) { return $false }
        $reader.BaseStream.Position = 60
        $reader.BaseStream.Position = $reader.ReadUInt32()
        return $reader.BaseStream.Position + 4 -le $reader.BaseStream.Length -and $reader.ReadUInt32() -eq 0x4550
    } finally { $reader.Dispose() }
}

function Assert-Digest($Path) {
    $reader = [IO.BinaryReader]::new([IO.File]::OpenRead((Resolve-Path -LiteralPath $Path).Path))
    try {
        $reader.BaseStream.Position = 60
        $optional = $reader.ReadUInt32() + 24
        $reader.BaseStream.Position = $optional
        $directory = switch ($reader.ReadUInt16()) { 0x10b {96} 0x20b {112} default {throw "Invalid PE $Path"} }
        $reader.BaseStream.Position = $optional + $directory + 32
        $certOffset = $reader.ReadUInt32()
        $certSize = $reader.ReadUInt32()
        if ($certOffset -eq 0 -or $certSize -lt 8) { throw "Unsigned PE $Path" }
        $reader.BaseStream.Position = $certOffset
        $length = $reader.ReadUInt32()
        if ($length -lt 8 -or $length -gt $certSize) { throw "Invalid certificate table on $Path" }
        $reader.BaseStream.Position += 4
        $cms = [Security.Cryptography.Pkcs.SignedCms]::new()
        $cms.Decode($reader.ReadBytes($length - 8))
        $data = [System.Formats.Asn1.AsnReader]::new($cms.ContentInfo.Content, 'BER')
        $content = $data.ReadSequence()
        [void]$content.ReadEncodedValue()
        $oid = $content.ReadSequence().ReadSequence().ReadObjectIdentifier()
        if ($oid -ne '2.16.840.1.101.3.4.2.1' -or $cms.SignerInfos.Count -ne 1 -or
            '1.3.6.1.4.1.311.3.3.1' -notin $cms.SignerInfos[0].UnsignedAttributes.Oid.Value) {
            throw "Expected SHA256 and RFC 3161 on $Path"
        }
    } finally { $reader.Dispose() }
}

function Get-CertThumbprint($Path) {
    $cert = [Security.Cryptography.X509Certificates.X509Certificate2]::new((Resolve-Path -LiteralPath $Path).Path)
    try { return $cert.Thumbprint.ToLowerInvariant() } finally { $cert.Dispose() }
}

function Trust-PublicKey($Path) {
    foreach ($store in 'Root','TrustedPublisher') {
        Import-Certificate -FilePath (Resolve-Path $Path).Path -CertStoreLocation "Cert:\LocalMachine\$store" | Out-Null
    }
}

function Assert-Signature($Path, $Thumbprint) {
    Write-Host "Verifying $Path"
    $output = & $tool verify /pa /all /v /tw $Path 2>&1
    $output | ForEach-Object { "$_" } | Out-Host
    if ($LASTEXITCODE -ne 0 -or ($output | Where-Object { "$_" -match 'SignTool Warning:' })) {
        throw "signtool failed for $Path"
    }
    $signature = Get-AuthenticodeSignature -LiteralPath $Path
    if ($signature.Status -ne 'Valid') { throw "Invalid signature on $Path" }
    if ($Thumbprint) {
        if ($signature.SignerCertificate.Thumbprint -ne $Thumbprint) { throw "Wrong signer on $Path" }
    } elseif ($signature.SignerCertificate.GetNameInfo('SimpleName',$false) -notin 'Microsoft Corporation','Microsoft Windows','Microsoft Windows Publisher') {
        throw "Unexpected upstream signer on $Path"
    }
    Assert-Digest $Path
}

function Get-Installer($Root) {
    $report = Get-Content -Raw "$Root/win.json" | ConvertFrom-Json
    if ($report.sourceCommit -cne $env:GITHUB_SHA -or $report.file -cnotmatch '^Bitcoin-Control-Center-v\d+\.\d+\.\d+_\d+-win-x64\.exe$') {
        throw 'Invalid installer identity'
    }
    $file = Join-Path $Root $report.file
    Assert-Hash $file $env:INSTALLER_SHA256
    Assert-Hash $file $report.sha256
    return $file
}

if ($MyInvocation.InvocationName -eq '.') { return }
if ($Mode -ne 'test' -or !$Target -or (git rev-parse HEAD) -cne $env:GITHUB_SHA) { throw 'Expected rehearsal at workflow commit' }

if ($Target -eq 'inner') {
    Expand-Bundle input/pe.tar $env:PE_SHA256 pe
    $manifest = Read-Bundle pe
    $paths = foreach ($item in $manifest.files) {
        $file = Join-Path pe $item.path
        $item | Add-Member -NotePropertyName upstream -NotePropertyValue $false
        if ($item.path -in $upstream) {
            try {
                Assert-Signature $file $null
                $item.upstream = $true
                continue
            } catch { Write-Host "Signing $file because $_" }
        }
        $file
    }
    $public = 'pe/inner.cer'
} else {
    $paths = @(Get-Installer input)
    $public = 'input/installer.cer'
}

$cert = New-SelfSignedCertificate -Type CodeSigningCert -Subject "CN=Rehearsal-$([guid]::NewGuid())" -CertStoreLocation Cert:\CurrentUser\My -KeyExportPolicy NonExportable
Export-Certificate -Cert $cert -FilePath $public | Out-Null
Trust-PublicKey $public
foreach ($attempt in 1..3) {
    & $tool sign /v /sha1 $cert.Thumbprint /fd SHA256 /tr http://timestamp.acs.microsoft.com /td SHA256 @paths
    if ($LASTEXITCODE -eq 0) { break }
    if ($attempt -eq 3) { throw 'Signing failed' }
    Start-Sleep -Seconds (5 * $attempt)
}
foreach ($path in $paths) { Assert-Signature $path $cert.Thumbprint }

if ($Target -eq 'inner') {
    foreach ($item in $manifest.files) {
        $file = Join-Path pe $item.path
        $item.sha256 = (Get-FileHash -LiteralPath $file).Hash.ToLowerInvariant()
        $item.size = (Get-Item -LiteralPath $file).Length
    }
    $manifest | ConvertTo-Json -Depth 5 | Set-Content pe/manifest.json
    [System.Formats.Tar.TarFile]::CreateFromDirectory((Resolve-Path pe).Path, (Join-Path $PWD 'signed.tar'), $false)
    "sha256=$((Get-FileHash signed.tar).Hash.ToLowerInvariant())" >> $env:GITHUB_OUTPUT
} else {
    "thumbprint=$($cert.Thumbprint.ToLowerInvariant())" >> $env:GITHUB_OUTPUT
}
