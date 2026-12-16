param([ValidateSet('test','azure')]$Mode, [ValidateSet('check','inner','installer')]$Target)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
$tool = "${env:ProgramFiles(x86)}\Windows Kits\10\bin\10.0.26100.0\x64\signtool.exe"
$expectedSignToolPrefix = '10.0.26100.'
$artifactSigningPackageVersion = '1.0.146'
$artifactSigningPackageUrl = "https://api.nuget.org/v3-flatcontainer/microsoft.artifactsigning.client/$artifactSigningPackageVersion/microsoft.artifactsigning.client.$artifactSigningPackageVersion.nupkg"
$artifactSigningPackageSha256 = '7761e5d8f31e54b764da21d33cd8b0a2940e1b05526c7dfcb5e94b0431426f70'
$azureConfigVars = @(
    'AZURE_TENANT_ID'
    'AZURE_CLIENT_ID'
    'AZURE_SUBSCRIPTION_ID'
    'AZURE_SIGNING_ENDPOINT'
    'AZURE_SIGNING_ACCOUNT'
    'AZURE_SIGNING_PROFILE'
    'WINDOWS_SIGNING_PUBLISHER_SUBJECT'
)
$uninstaller = 'Uninstall Bitcoin Control Center.exe'
$upstream = 'd3dcompiler_47.dll','dxcompiler.dll','dxil.dll'
$sha256Oid = '2.16.840.1.101.3.4.2.1'
$upstreamTimestampOids = '2.16.840.1.101.3.4.2.1','2.16.840.1.101.3.4.2.2','2.16.840.1.101.3.4.2.3'
$rfc3161Oid = '1.3.6.1.4.1.311.3.3.1'
$x500OidMap = @{
    CN = '2.5.4.3'
    L = '2.5.4.7'
    S = '2.5.4.8'
    ST = '2.5.4.8'
    O = '2.5.4.10'
    OU = '2.5.4.11'
    C = '2.5.4.6'
    STREET = '2.5.4.9'
    SERIALNUMBER = '2.5.4.5'
    DC = '0.9.2342.19200300.100.1.25'
    UID = '0.9.2342.19200300.100.1.1'
    E = '1.2.840.113549.1.9.1'
    EMAILADDRESS = '1.2.840.113549.1.9.1'
}

function Assert-Hash($Path, $Expected) {
    if ($Expected -cnotmatch '\A[a-f0-9]{64}\z' -or (Get-FileHash -LiteralPath $Path).Hash -ne $Expected) {
        throw "Hash mismatch for $Path"
    }
}

function Assert-SafePath($Name) {
    if ([string]::IsNullOrEmpty($Name) -or $Name.StartsWith('/') -or $Name.EndsWith('/')) {
        throw "Unsafe tar path $Name"
    }
    foreach ($part in $Name.Split('/')) {
        if (!$part -or $part -eq '.' -or $part -eq '..' -or
            $part -match '[<>:"\\|?*\x00-\x1f]|[. ]$|^(con|prn|aux|nul|com\d|lpt\d)(\.|$)') {
            throw "Unsafe tar path $Name"
        }
    }
}

function Expand-Bundle($Path, $Expected, $Destination) {
    Assert-Hash $Path $Expected
    $root = (New-Item -ItemType Directory -Path $Destination).FullName
    $seen = [Collections.Generic.HashSet[string]]::new([StringComparer]::OrdinalIgnoreCase)
    $reader = [System.Formats.Tar.TarReader]::new([IO.File]::OpenRead((Resolve-Path -LiteralPath $Path).Path))
    try {
        while ($entry = $reader.GetNextEntry()) {
            $name = $entry.Name.TrimEnd('/')
            Assert-SafePath $name
            if (!$seen.Add($name)) { throw "Duplicate tar path $name" }
            $file = Join-Path $root $name
            if ($entry.EntryType -eq 'Directory') {
                [void][IO.Directory]::CreateDirectory($file)
            } elseif ($entry.EntryType -in 'RegularFile','V7RegularFile') {
                [void][IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($file))
                $entry.ExtractToFile($file, $false)
            } else { throw "Unexpected tar entry $name" }
        }
    } catch [IO.InvalidDataException], [IO.EndOfStreamException] {
        throw "Corrupt tar archive ${Path}: $($_.Exception.Message)"
    } finally { $reader.Dispose() }
}

function Read-Bundle($Root, [switch]$Signed, [string]$SigningMode = 'test') {
    try {
        $manifest = Get-Content -Raw -LiteralPath "$Root/manifest.json" | ConvertFrom-Json
    } catch {
        throw "Invalid manifest JSON in ${Root}: $($_.Exception.Message)"
    }
    $expectedCommit = if ($env:SOURCE_SHA) { $env:SOURCE_SHA } else { $env:GITHUB_SHA }
    if ($manifest.unsignedElevateSha256 -cnotmatch '\A[a-f0-9]{64}\z' -or
        $manifest.lockSha256 -cnotmatch '\A[a-f0-9]{64}\z' -or
        $manifest.schema -ne 1 -or $manifest.sourceCommit -cne $expectedCommit -or
        $manifest.builder -cne '26.18.0' -or $manifest.releaseVersion -notmatch '^\d+\.\d+\.\d+:\d+$') {
        throw 'Wrong build identity'
    }
    if (!$manifest.PSObject.Properties['nonPeFiles'] -or $null -eq $manifest.nonPeFiles) {
        throw 'Missing nonPeFiles in manifest'
    }
    if ($Signed -and $manifest.PSObject.Properties['signingMode'] -and $manifest.signingMode -cne $SigningMode) {
        throw "Unexpected manifest signingMode $($manifest.signingMode) (expected $SigningMode)"
    }
    $hasInnerCert = $Signed -and $SigningMode -eq 'test'
    $expected = @{'manifest.json' = $true}
    if ($hasInnerCert) { $expected.Add('inner.cer',$true) }
    $allPaths = [Collections.Generic.HashSet[string]]::new([StringComparer]::OrdinalIgnoreCase)
    [void]$allPaths.Add('manifest.json')
    if ($hasInnerCert) { [void]$allPaths.Add('inner.cer') }
    foreach ($item in @($manifest.files)) {
        Assert-SafePath $item.path
        if (!$allPaths.Add($item.path)) { throw "Duplicate manifest path $($item.path)" }
        $expected.Add($item.path,$true)
    }
    foreach ($item in @($manifest.nonPeFiles)) {
        Assert-SafePath $item.path
        if (!$allPaths.Add($item.path)) { throw "Duplicate manifest path $($item.path)" }
        if ($item.sha256 -cnotmatch '\A[a-f0-9]{64}\z' -or $item.size -lt 0) {
            throw "Invalid non-PE entry $($item.path)"
        }
    }
    $actual = @(Get-ChildItem -LiteralPath $Root -Recurse -Force -File)
    if ($actual.Count -ne $expected.Count) { throw 'Bundle file count mismatch' }
    $base = (Resolve-Path $Root).Path
    foreach ($file in $actual) {
        $name = [IO.Path]::GetRelativePath($base,$file.FullName).Replace('\','/')
        if (!$expected.ContainsKey($name)) { throw "Unlisted file $name" }
    }
    foreach ($item in @($manifest.files)) {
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
        $peOffset = [int64]$reader.ReadUInt32()
        if ($peOffset + 4 -gt $reader.BaseStream.Length) { return $false }
        $reader.BaseStream.Position = $peOffset
        return $reader.ReadUInt32() -eq 0x4550
    } finally { $reader.Dispose() }
}

function Compute-HashByOid([byte[]]$Data, [string]$Oid) {
    switch ($Oid) {
        '2.16.840.1.101.3.4.2.1' { return ,([Security.Cryptography.SHA256]::HashData($Data)) }
        '2.16.840.1.101.3.4.2.2' { return ,([Security.Cryptography.SHA384]::HashData($Data)) }
        '2.16.840.1.101.3.4.2.3' { return ,([Security.Cryptography.SHA512]::HashData($Data)) }
        default { throw "Unsupported hash algorithm OID $Oid" }
    }
}

function Assert-Digest($Path, [switch]$Upstream) {
    $reader = [IO.BinaryReader]::new([IO.File]::OpenRead((Resolve-Path -LiteralPath $Path).Path))
    try {
        $streamLength = $reader.BaseStream.Length
        if ($streamLength -lt 64 -or $reader.ReadUInt16() -ne 0x5a4d) { throw "Invalid PE $Path" }
        $reader.BaseStream.Position = 60
        $peOffset = [int64]$reader.ReadUInt32()
        if ($peOffset + 26 -gt $streamLength) { throw "Invalid PE $Path" }
        $reader.BaseStream.Position = $peOffset
        if ($reader.ReadUInt32() -ne 0x4550) { throw "Invalid PE $Path" }
        $optional = $peOffset + 24
        $reader.BaseStream.Position = $optional
        $directory = switch ($reader.ReadUInt16()) { 0x10b {96} 0x20b {112} default {throw "Invalid PE $Path"} }
        if ($optional + $directory + 40 -gt $streamLength) { throw "Invalid PE $Path" }
        $reader.BaseStream.Position = $optional + $directory - 4
        if ($reader.ReadUInt32() -le 4) { throw "Unsigned PE $Path" }
        $reader.BaseStream.Position = $optional + $directory + 32
        $certOffset = [int64]$reader.ReadUInt32()
        $certSize = [int64]$reader.ReadUInt32()
        if ($certOffset -eq 0 -or $certSize -lt 8 -or ($certOffset + $certSize) -gt $streamLength) {
            throw "Unsigned PE $Path"
        }
        $reader.BaseStream.Position = $certOffset
        $length = [int64]$reader.ReadUInt32()
        [void]$reader.ReadUInt16()
        $certType = $reader.ReadUInt16()
        if ($length -lt 8 -or $length -gt $certSize -or $certType -ne 2) {
            throw "Invalid certificate table on $Path"
        }
        $raw = $reader.ReadBytes([int]($length - 8))
        $ber = [System.Formats.Asn1.AsnReader]::new($raw, 'BER')
        $cms = [Security.Cryptography.Pkcs.SignedCms]::new()
        $cms.Decode($ber.ReadEncodedValue().ToArray())
        $data = [System.Formats.Asn1.AsnReader]::new($cms.ContentInfo.Content, 'BER')
        $content = $data.ReadSequence()
        [void]$content.ReadEncodedValue()
        $fileDigestOid = $content.ReadSequence().ReadSequence().ReadObjectIdentifier()
        if ($fileDigestOid -ne $sha256Oid -or $cms.SignerInfos.Count -ne 1) {
            throw "Expected SHA256 and RFC 3161 on $Path"
        }
        $signer = $cms.SignerInfos[0]
        if ($signer.DigestAlgorithm.Value -ne $sha256Oid) {
            throw "Expected SHA256 signer digest on $Path"
        }
        $tsAttrs = @($signer.UnsignedAttributes | Where-Object { $_.Oid.Value -eq $rfc3161Oid })
        if ($tsAttrs.Count -lt 1 -or $tsAttrs[0].Values.Count -lt 1) {
            throw "Expected SHA256 and RFC 3161 on $Path"
        }
        $tsBytes = $tsAttrs[0].Values[0].RawData
        $tsCms = [Security.Cryptography.Pkcs.SignedCms]::new()
        $tsCms.Decode($tsBytes)
        if ($tsCms.ContentInfo.ContentType.Value -ne '1.2.840.113549.1.9.16.1.4' -or $tsCms.SignerInfos.Count -lt 1) {
            throw "Invalid RFC 3161 timestamp on $Path"
        }
        $tsCms.CheckSignature($true)
        [byte[]]$tstInfoBytes = $tsCms.ContentInfo.Content
        if ($tstInfoBytes.Length -gt 0 -and $tstInfoBytes[0] -eq 0x04) {
            $tstReader = [System.Formats.Asn1.AsnReader]::new($tstInfoBytes, 'BER')
            [byte[]]$tstInfoBytes = $tstReader.ReadOctetString()
        }
        $tokenInfo = $null
        $consumed = 0
        if (![Security.Cryptography.Pkcs.Rfc3161TimestampTokenInfo]::TryDecode([ReadOnlyMemory[byte]]::new($tstInfoBytes), [ref]$tokenInfo, [ref]$consumed) -or
            $consumed -ne $tstInfoBytes.Length -or $null -eq $tokenInfo) {
            throw "Invalid RFC 3161 timestamp on $Path"
        }
        $tsHashOid = $tokenInfo.HashAlgorithmId.Value
        $allowedTsOids = if ($Upstream) { $upstreamTimestampOids } else { @($sha256Oid) }
        if ($tsHashOid -notin $allowedTsOids) {
            throw "Expected SHA256 RFC 3161 timestamp digest on $Path"
        }
        if ($tokenInfo.Timestamp -eq [DateTimeOffset]::MinValue) {
            throw "Missing RFC 3161 timestamp value on $Path"
        }
        [byte[]]$expectedImprint = Compute-HashByOid $signer.GetSignature() $tsHashOid
        [byte[]]$actualImprint = $tokenInfo.GetMessageHash().ToArray()
        if (![Linq.Enumerable]::SequenceEqual($expectedImprint, $actualImprint)) {
            throw "RFC 3161 timestamp imprint mismatch on $Path"
        }
    } finally { $reader.Dispose() }
}

function Resolve-X500AttributeOid([string]$Key) {
    $trimmed = $Key.Trim()
    if ([string]::IsNullOrEmpty($trimmed)) { throw 'Empty X.500 attribute key' }
    $upper = $trimmed.ToUpperInvariant()
    if ($x500OidMap.ContainsKey($upper)) { return $x500OidMap[$upper] }
    if ($upper -match '^OID\.(\d+(?:\.\d+)+)$') { return $Matches[1] }
    if ($upper -match '^\d+(?:\.\d+)+$') { return $upper }
    $resolved = [Security.Cryptography.Oid]::new($trimmed).Value
    if ([string]::IsNullOrEmpty($resolved) -or $resolved -notmatch '^\d+(?:\.\d+)+$') {
        throw "Unknown X.500 attribute key $trimmed"
    }
    return $resolved
}

function Get-X500RdnList([Security.Cryptography.X509Certificates.X500DistinguishedName]$Dn) {
    $reader = [System.Formats.Asn1.AsnReader]::new($Dn.RawData, 'BER')
    $seq = $reader.ReadSequence()
    $rdns = [Collections.Generic.List[object]]::new()
    while ($seq.HasData) {
        $set = $seq.ReadSetOf()
        $attrs = [Collections.Generic.List[object]]::new()
        while ($set.HasData) {
            $atv = $set.ReadSequence()
            $oid = $atv.ReadObjectIdentifier()
            $tag = $atv.PeekTag()
            if ($tag.TagClass -ne [System.Formats.Asn1.TagClass]::Universal) {
                throw "Unsupported X.500 value tag on OID $oid"
            }
            $value = $atv.ReadCharacterString([System.Formats.Asn1.UniversalTagNumber]$tag.TagValue)
            $attrs.Add([pscustomobject]@{ oid = $oid; value = $value })
        }
        $rdns.Add(@($attrs | Sort-Object oid, value))
    }
    $rdns.Reverse()
    return ,$rdns.ToArray()
}

function ConvertFrom-X500Subject([string]$Subject) {
    if ([string]::IsNullOrWhiteSpace($Subject)) { throw 'Empty X.500 subject' }
    $len = $Subject.Length
    $i = 0
    $rdns = [Collections.Generic.List[object]]::new()
    while ($i -lt $len) {
        $attrs = [Collections.Generic.List[object]]::new()
        while ($true) {
            while ($i -lt $len -and [char]::IsWhiteSpace($Subject[$i])) { $i++ }
            $keyStart = $i
            while ($i -lt $len -and $Subject[$i] -ne '=' -and $Subject[$i] -ne ',' -and $Subject[$i] -ne ';' -and $Subject[$i] -ne '+') { $i++ }
            if ($i -ge $len -or $Subject[$i] -ne '=') { throw "Invalid X.500 subject: $Subject" }
            $oid = Resolve-X500AttributeOid $Subject.Substring($keyStart, $i - $keyStart)
            $i++
            while ($i -lt $len -and [char]::IsWhiteSpace($Subject[$i])) { $i++ }
            $sb = [Text.StringBuilder]::new()
            if ($i -lt $len -and $Subject[$i] -eq '"') {
                $i++
                $closed = $false
                while ($i -lt $len) {
                    $ch = $Subject[$i]
                    if ($ch -eq '"') {
                        if ($i + 1 -lt $len -and $Subject[$i + 1] -eq '"') {
                            [void]$sb.Append('"')
                            $i += 2
                        } else {
                            $i++
                            $closed = $true
                            break
                        }
                    } elseif ($ch -eq '\') {
                        if ($i + 1 -ge $len) { throw "Unterminated escape in X.500 subject: $Subject" }
                        [void]$sb.Append($Subject[$i + 1])
                        $i += 2
                    } else {
                        [void]$sb.Append($ch)
                        $i++
                    }
                }
                if (!$closed) { throw "Unterminated quote in X.500 subject: $Subject" }
                while ($i -lt $len -and [char]::IsWhiteSpace($Subject[$i])) { $i++ }
                $value = $sb.ToString()
            } else {
                $hexBytes = [Collections.Generic.List[byte]]::new()
                $trailingSpaces = 0
                while ($i -lt $len) {
                    $ch = $Subject[$i]
                    if ($ch -eq ',' -or $ch -eq ';' -or $ch -eq '+') { break }
                    if ($ch -eq '\') {
                        if ($i + 1 -ge $len) { throw "Unterminated escape in X.500 subject: $Subject" }
                        if ($i + 2 -lt $len -and $Subject.Substring($i + 1, 2) -match '^[0-9A-Fa-f]{2}$') {
                            $hexBytes.Add([Convert]::ToByte($Subject.Substring($i + 1, 2), 16))
                            $trailingSpaces = 0
                            $i += 3
                            continue
                        }
                        if ($hexBytes.Count -gt 0) {
                            [void]$sb.Append([Text.Encoding]::UTF8.GetString($hexBytes.ToArray()))
                            $hexBytes.Clear()
                        }
                        [void]$sb.Append($Subject[$i + 1])
                        $trailingSpaces = 0
                        $i += 2
                    } else {
                        if ($hexBytes.Count -gt 0) {
                            [void]$sb.Append([Text.Encoding]::UTF8.GetString($hexBytes.ToArray()))
                            $hexBytes.Clear()
                        }
                        [void]$sb.Append($ch)
                        if ([char]::IsWhiteSpace($ch)) { $trailingSpaces++ } else { $trailingSpaces = 0 }
                        $i++
                    }
                }
                if ($hexBytes.Count -gt 0) {
                    [void]$sb.Append([Text.Encoding]::UTF8.GetString($hexBytes.ToArray()))
                }
                if ($trailingSpaces -gt 0) { $sb.Length -= $trailingSpaces }
                $value = $sb.ToString()
            }
            $attrs.Add([pscustomobject]@{ oid = $oid; value = $value })
            if ($i -lt $len -and $Subject[$i] -eq '+') {
                $i++
                continue
            }
            break
        }
        $rdns.Add(@($attrs | Sort-Object oid, value))
        if ($i -lt $len) {
            if ($Subject[$i] -ne ',' -and $Subject[$i] -ne ';') { throw "Invalid X.500 delimiter in: $Subject" }
            $i++
            while ($i -lt $len -and [char]::IsWhiteSpace($Subject[$i])) { $i++ }
            if ($i -ge $len) { throw "Trailing delimiter in X.500 subject: $Subject" }
        }
    }
    return ,$rdns.ToArray()
}

function Test-X500SubjectMatch([Security.Cryptography.X509Certificates.X500DistinguishedName]$Actual, [string]$Expected) {
    $actualRdns = Get-X500RdnList $Actual
    $expectedRdns = ConvertFrom-X500Subject $Expected
    if ($actualRdns.Count -ne $expectedRdns.Count) { return $false }
    for ($idx = 0; $idx -lt $actualRdns.Count; $idx++) {
        $aSet = @($actualRdns[$idx])
        $eSet = @($expectedRdns[$idx])
        if ($aSet.Count -ne $eSet.Count) { return $false }
        for ($j = 0; $j -lt $aSet.Count; $j++) {
            if ($aSet[$j].oid -cne $eSet[$j].oid -or $aSet[$j].value -cne $eSet[$j].value) {
                return $false
            }
        }
    }
    return $true
}

function Get-CertThumbprint($Path) {
    $cert = [Security.Cryptography.X509Certificates.X509Certificate2]::new((Resolve-Path -LiteralPath $Path).Path)
    try { return $cert.Thumbprint.ToLowerInvariant() } finally { $cert.Dispose() }
}

function Get-CertSubject($Path) {
    $cert = [Security.Cryptography.X509Certificates.X509Certificate2]::new((Resolve-Path -LiteralPath $Path).Path)
    try { return $cert.Subject } finally { $cert.Dispose() }
}

function Trust-PublicKey($Path) {
    foreach ($store in 'Root','TrustedPublisher') {
        Import-Certificate -FilePath (Resolve-Path $Path).Path -CertStoreLocation "Cert:\LocalMachine\$store" | Out-Null
    }
}

function Assert-Signature($Path, [string]$Thumbprint, [string]$ExpectedSubject, [switch]$Upstream) {
    Write-Host "Verifying $Path"
    $output = & $tool verify /pa /all /v /tw $Path 2>&1
    $output | ForEach-Object { "$_" } | Out-Host
    if ($LASTEXITCODE -ne 0 -or ($output | Where-Object { "$_" -match 'SignTool Warning:' })) {
        $detail = ($output | ForEach-Object { "$_" } | Where-Object { $_ -match 'SignTool (Error|Warning):' }) -join '; '
        $status = (Get-AuthenticodeSignature -LiteralPath $Path).Status
        throw "signtool failed for $Path (AuthenticodeStatus=$status): $detail"
    }
    $signature = Get-AuthenticodeSignature -LiteralPath $Path
    if ($signature.Status -ne 'Valid') { throw "Invalid signature on $Path" }
    if ($Upstream) {
        if ($signature.SignerCertificate.GetNameInfo('SimpleName',$false) -notin 'Microsoft Corporation','Microsoft Windows','Microsoft Windows Publisher') {
            throw "Unexpected upstream signer on $Path"
        }
    } else {
        if (!$Thumbprint -and !$ExpectedSubject) { throw "Missing expected signer identity for $Path" }
        if ($Thumbprint -and $signature.SignerCertificate.Thumbprint -ne $Thumbprint) {
            throw "Wrong signer on $Path"
        }
        if ($ExpectedSubject -and !(Test-X500SubjectMatch $signature.SignerCertificate.SubjectName $ExpectedSubject)) {
            throw "Subject mismatch on $Path"
        }
    }
    Assert-Digest $Path -Upstream:$Upstream
}

function Get-Installer($Root) {
    $report = Get-Content -Raw -LiteralPath "$Root/win.json" | ConvertFrom-Json
    $expectedCommit = if ($env:SOURCE_SHA) { $env:SOURCE_SHA } else { $env:GITHUB_SHA }
    if ($report.sourceCommit -cne $expectedCommit -or $report.file -cnotmatch '^Bitcoin-Control-Center-v\d+\.\d+\.\d+_\d+-win-x64\.exe$') {
        throw 'Invalid installer identity'
    }
    $file = Join-Path $Root $report.file
    Assert-Hash $file $env:INSTALLER_SHA256
    Assert-Hash $file $report.sha256
    return $file
}

function Assert-Unsigned($Path) {
    $status = (Get-AuthenticodeSignature -LiteralPath $Path).Status
    if ($status -ne 'NotSigned') {
        throw "Expected unsigned PE $Path, got $status"
    }
}

function Get-SignerSubject($Path) {
    $signature = Get-AuthenticodeSignature -LiteralPath $Path
    if ($signature.Status -ne 'Valid' -or $null -eq $signature.SignerCertificate) {
        throw "No valid signer certificate on $Path"
    }
    return $signature.SignerCertificate.Subject
}

function Write-GitHubOutput([string]$Key, [string]$Value) {
    if (!$env:GITHUB_OUTPUT) { return }
    if ($Value -match '[\r\n]') {
        $delim = "EOF_$([guid]::NewGuid().ToString('N'))"
        @(
            "$Key<<$delim"
            $Value
            $delim
        ) | Add-Content -LiteralPath $env:GITHUB_OUTPUT -Encoding utf8
    } else {
        "$Key=$Value" | Add-Content -LiteralPath $env:GITHUB_OUTPUT -Encoding utf8
    }
}

function Resolve-AzureSigningConfig {
    $values = @{}
    $missing = [Collections.Generic.List[string]]::new()
    $present = 0
    foreach ($name in $azureConfigVars) {
        $raw = [Environment]::GetEnvironmentVariable($name)
        $trimmed = if ($null -eq $raw) { '' } else { $raw.Trim() }
        $values[$name] = $trimmed
        if ($trimmed -eq '') {
            $missing.Add($name)
        } else {
            $present++
        }
    }
    $require = ($env:REQUIRE_PUBLISHER_SIGNING -eq 'true')
    if ($present -gt 0 -and $present -lt $azureConfigVars.Count) {
        throw "Partial Azure Artifact Signing configuration: missing $($missing -join ', ')"
    }
    if ($present -eq 0) {
        if ($require) {
            throw 'Publisher signing is required, but no Azure Artifact Signing variables are configured.'
        }
        return [pscustomobject]@{
            mode = 'unsigned'
            signingLabel = 'no publisher signing configured'
            endpoint = ''
            account = ''
            profile = ''
            publisherSubject = ''
        }
    }
    if ($values['AZURE_SIGNING_ENDPOINT'] -notmatch '^https://[a-z0-9-]+\.codesigning\.azure\.net/?$') {
        throw 'Invalid AZURE_SIGNING_ENDPOINT: expected https://<region>.codesigning.azure.net'
    }
    [void](ConvertFrom-X500Subject $values['WINDOWS_SIGNING_PUBLISHER_SUBJECT'])
    return [pscustomobject]@{
        mode = 'azure'
        signingLabel = 'Azure Artifact Signing'
        endpoint = $values['AZURE_SIGNING_ENDPOINT'].TrimEnd('/')
        account = $values['AZURE_SIGNING_ACCOUNT']
        profile = $values['AZURE_SIGNING_PROFILE']
        publisherSubject = $values['WINDOWS_SIGNING_PUBLISHER_SUBJECT']
    }
}

function Assert-SignToolVersion {
    if (!(Test-Path -LiteralPath $tool)) {
        throw "Pinned signtool.exe not found at $tool"
    }
    $version = (Get-Item -LiteralPath $tool).VersionInfo.ProductVersion
    if (!$version -or !$version.StartsWith($expectedSignToolPrefix, [StringComparison]::Ordinal)) {
        throw "Unexpected signtool.exe version '$version' (expected prefix $expectedSignToolPrefix)"
    }
}

function Install-ArtifactSigningDlib([string]$Destination) {
    [void][IO.Directory]::CreateDirectory($Destination)
    $nupkg = Join-Path $Destination "Microsoft.ArtifactSigning.Client.$artifactSigningPackageVersion.nupkg"
    foreach ($attempt in 1..3) {
        try {
            Invoke-WebRequest -Uri $artifactSigningPackageUrl -OutFile $nupkg -UseBasicParsing
            break
        } catch {
            if ($attempt -eq 3) { throw "Failed to download Microsoft.ArtifactSigning.Client ${artifactSigningPackageVersion}: $($_.Exception.Message)" }
            Start-Sleep -Seconds (5 * $attempt)
        }
    }
    Assert-Hash $nupkg $artifactSigningPackageSha256
    $extractDir = Join-Path $Destination 'pkg'
    [System.IO.Compression.ZipFile]::ExtractToDirectory($nupkg, $extractDir)
    $dlib = Join-Path $extractDir 'bin\x64\Azure.CodeSigning.Dlib.dll'
    if (!(Test-Path -LiteralPath $dlib)) {
        throw "Pinned Artifact Signing dlib missing at $dlib"
    }
    return $dlib
}

function Write-ArtifactSigningMetadata([string]$Path, $Config) {
    $payload = [ordered]@{
        Endpoint = $Config.endpoint
        CodeSigningAccountName = $Config.account
        CertificateProfileName = $Config.profile
        ExcludeCredentials = @(
            'EnvironmentCredential'
            'ManagedIdentityCredential'
            'WorkloadIdentityCredential'
            'SharedTokenCacheCredential'
            'VisualStudioCredential'
            'VisualStudioCodeCredential'
            'AzurePowerShellCredential'
            'AzureDeveloperCliCredential'
            'InteractiveBrowserCredential'
        )
    }
    $json = $payload | ConvertTo-Json -Depth 4
    $utf8NoBom = [Text.UTF8Encoding]::new($false)
    [IO.File]::WriteAllText($Path, "$json`n", $utf8NoBom)
}

if ($MyInvocation.InvocationName -eq '.') { return }
$expectedCommit = if ($env:SOURCE_SHA) { $env:SOURCE_SHA } else { $env:GITHUB_SHA }
if (!$Mode -or !$Target -or (git rev-parse HEAD) -cne $expectedCommit) {
    throw 'Expected signing script at workflow commit'
}

if ($Mode -eq 'azure') {
    $config = Resolve-AzureSigningConfig
    if ($Target -eq 'check') {
        Write-GitHubOutput 'signing_mode' $config.mode
        Write-GitHubOutput 'signing_label' $config.signingLabel
        Write-GitHubOutput 'publisher_subject' $config.publisherSubject
        return
    }
    if ($config.mode -eq 'unsigned') {
        Write-Host '::warning::No Azure Artifact Signing variables are configured; continuing in unsigned passthrough mode.'
        if ($env:GITHUB_STEP_SUMMARY) {
            '- Windows signing: unsigned passthrough (no Azure Artifact Signing variables configured)' |
                Add-Content -LiteralPath $env:GITHUB_STEP_SUMMARY -Encoding utf8
        }
        if ($Target -eq 'inner') {
            Expand-Bundle input/pe.tar $env:PE_SHA256 pe
            $manifest = Read-Bundle pe
            foreach ($item in @($manifest.files)) {
                $item | Add-Member -NotePropertyName upstream -NotePropertyValue $false -Force
            }
            $manifest | Add-Member -NotePropertyName signingMode -NotePropertyValue 'unsigned' -Force
            $manifest | ConvertTo-Json -Depth 5 | Set-Content -LiteralPath pe/manifest.json
            [System.Formats.Tar.TarFile]::CreateFromDirectory((Resolve-Path -LiteralPath pe).Path, (Join-Path $PWD 'signed.tar'), $false)
            Write-GitHubOutput 'sha256' (Get-FileHash -LiteralPath signed.tar).Hash.ToLowerInvariant()
            Write-GitHubOutput 'signing_mode' 'unsigned'
            Write-GitHubOutput 'signing_label' $config.signingLabel
            Write-GitHubOutput 'publisher_subject' ''
        } else {
            $installer = Get-Installer input
            Assert-Unsigned $installer
            Write-GitHubOutput 'signing_mode' 'unsigned'
            Write-GitHubOutput 'signing_label' $config.signingLabel
            Write-GitHubOutput 'publisher' ''
        }
        return
    }

    Assert-SignToolVersion
    if ($Target -eq 'inner') {
        Expand-Bundle input/pe.tar $env:PE_SHA256 pe
        $manifest = Read-Bundle pe
        $paths = @(foreach ($item in @($manifest.files)) {
            $file = Join-Path pe $item.path
            $item | Add-Member -NotePropertyName upstream -NotePropertyValue $false -Force
            if ($item.path -in $upstream) {
                try {
                    Assert-Signature $file -Upstream
                    $item.upstream = $true
                    continue
                } catch { Write-Host "Signing $file because $_" }
            }
            $file
        })
    } else {
        $paths = @(Get-Installer input)
    }

    $dlibWork = Join-Path $env:RUNNER_TEMP "acs-dlib-$([guid]::NewGuid())"
    try {
        $dlib = Install-ArtifactSigningDlib $dlibWork
        $metadataPath = Join-Path $dlibWork 'metadata.json'
        Write-ArtifactSigningMetadata $metadataPath $config
        foreach ($attempt in 1..3) {
            & $tool sign /v /fd SHA256 /tr http://timestamp.acs.microsoft.com /td SHA256 /dlib $dlib /dmdf $metadataPath @paths
            if ($LASTEXITCODE -eq 0) { break }
            if ($attempt -eq 3) { throw 'Azure Artifact Signing failed after 3 attempts' }
            Start-Sleep -Seconds (10 * $attempt)
        }
    } finally {
        Remove-Item -LiteralPath $dlibWork -Recurse -Force -ErrorAction SilentlyContinue
    }

    foreach ($path in $paths) {
        Assert-Signature $path -ExpectedSubject $config.publisherSubject
    }

    if ($Target -eq 'inner') {
        foreach ($item in @($manifest.files)) {
            $file = Join-Path pe $item.path
            $item.sha256 = (Get-FileHash -LiteralPath $file).Hash.ToLowerInvariant()
            $item.size = (Get-Item -LiteralPath $file).Length
        }
        $manifest | Add-Member -NotePropertyName signingMode -NotePropertyValue 'azure' -Force
        $manifest | ConvertTo-Json -Depth 5 | Set-Content -LiteralPath pe/manifest.json
        [System.Formats.Tar.TarFile]::CreateFromDirectory((Resolve-Path -LiteralPath pe).Path, (Join-Path $PWD 'signed.tar'), $false)
        Write-GitHubOutput 'sha256' (Get-FileHash -LiteralPath signed.tar).Hash.ToLowerInvariant()
        Write-GitHubOutput 'signing_mode' 'azure'
        Write-GitHubOutput 'signing_label' $config.signingLabel
        Write-GitHubOutput 'publisher_subject' $config.publisherSubject
    } else {
        $verifiedPublisher = Get-SignerSubject $paths[0]
        Write-GitHubOutput 'signing_mode' 'azure'
        Write-GitHubOutput 'signing_label' $config.signingLabel
        Write-GitHubOutput 'publisher' $verifiedPublisher
    }
    return
}

if ($Target -eq 'check') { throw 'Check target is only valid in azure mode' }
Assert-SignToolVersion
if ($Target -eq 'inner') {
    Expand-Bundle input/pe.tar $env:PE_SHA256 pe
    $manifest = Read-Bundle pe
    $paths = @(foreach ($item in @($manifest.files)) {
        $file = Join-Path pe $item.path
        $item | Add-Member -NotePropertyName upstream -NotePropertyValue $false -Force
        if ($item.path -in $upstream) {
            try {
                Assert-Signature $file -Upstream
                $item.upstream = $true
                continue
            } catch { Write-Host "Signing $file because $_" }
        }
        $file
    })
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
foreach ($path in $paths) { Assert-Signature $path -Thumbprint $cert.Thumbprint -ExpectedSubject $cert.Subject }

if ($Target -eq 'inner') {
    foreach ($item in @($manifest.files)) {
        $file = Join-Path pe $item.path
        $item.sha256 = (Get-FileHash -LiteralPath $file).Hash.ToLowerInvariant()
        $item.size = (Get-Item -LiteralPath $file).Length
    }
    $manifest | Add-Member -NotePropertyName signingMode -NotePropertyValue 'test' -Force
    $manifest | ConvertTo-Json -Depth 5 | Set-Content -LiteralPath pe/manifest.json
    [System.Formats.Tar.TarFile]::CreateFromDirectory((Resolve-Path -LiteralPath pe).Path, (Join-Path $PWD 'signed.tar'), $false)
    Write-GitHubOutput 'sha256' (Get-FileHash -LiteralPath signed.tar).Hash.ToLowerInvariant()
} else {
    Write-GitHubOutput 'thumbprint' $cert.Thumbprint.ToLowerInvariant()
}
