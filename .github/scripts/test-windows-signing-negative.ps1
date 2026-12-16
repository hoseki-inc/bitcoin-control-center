param(
    [Parameter(Mandatory)]
    [ValidateSet('tamper-installer','tamper-tor','swap-uninstaller','corrupt-manifest','corrupt-tar','extra-pe','tamper-non-pe')]
    [string]$Case
)

. "$PSScriptRoot/verify-windows-installer.ps1"

if ((git rev-parse HEAD) -cne $env:GITHUB_SHA) { throw 'Expected workflow commit' }
New-Item -ItemType Directory -Path evidence -Force | Out-Null

$records = [Collections.Generic.List[object]]::new()

function Assert-FailsWith([string]$Subcase, [string]$ExpectedPattern, [scriptblock]$Action) {
    $caught = $null
    try {
        & $Action
    } catch {
        $caught = $_.Exception.Message
    }
    if ($null -eq $caught) {
        throw "Negative test $Case/$Subcase unexpectedly passed (expected /$ExpectedPattern/)"
    }
    if ($caught -notmatch $ExpectedPattern) {
        throw "Negative test $Case/$Subcase failed for the wrong reason: expected /$ExpectedPattern/, got: $caught"
    }
    $global:LASTEXITCODE = 0
    Write-Host "PASS (rejected as expected) $Case/$Subcase -> $caught"
    $records.Add(@{
        case = $Case
        subcase = $Subcase
        expectedPattern = $ExpectedPattern
        actualError = $caught
        passed = $true
    })
}

function Flip-FileByte([string]$Path, [int]$OffsetFromEnd = 16) {
    $bytes = [IO.File]::ReadAllBytes($Path)
    if ($bytes.Length -le $OffsetFromEnd) { throw "File too small to flip byte: $Path" }
    $idx = $bytes.Length - $OffsetFromEnd
    $bytes[$idx] = $bytes[$idx] -bxor 0xFF
    [IO.File]::WriteAllBytes($Path, $bytes)
}

function Flip-PEPayloadByte([string]$Path) {
    $bytes = [IO.File]::ReadAllBytes($Path)
    if ($bytes.Length -lt 64 -or [BitConverter]::ToUInt16($bytes, 0) -ne 0x5a4d) {
        throw "Invalid PE for payload tamper: $Path"
    }
    $peOffset = [int][BitConverter]::ToUInt32($bytes, 60)
    if ($peOffset + 26 -gt $bytes.Length -or [BitConverter]::ToUInt32($bytes, $peOffset) -ne 0x4550) {
        throw "Invalid PE header for payload tamper: $Path"
    }
    $numSections = [int][BitConverter]::ToUInt16($bytes, $peOffset + 6)
    $optSize = [int][BitConverter]::ToUInt16($bytes, $peOffset + 20)
    $optOffset = $peOffset + 24
    $dirOffset = switch ([BitConverter]::ToUInt16($bytes, $optOffset)) {
        0x10b { 96 }
        0x20b { 112 }
        default { throw "Invalid PE optional header for payload tamper: $Path" }
    }
    $certOffset = [int][BitConverter]::ToUInt32($bytes, $optOffset + $dirOffset + 32)
    $sectionTable = $optOffset + $optSize
    $targetOffset = -1
    for ($s = 0; $s -lt $numSections; $s++) {
        $sec = $sectionTable + ($s * 40)
        if ($sec + 40 -gt $bytes.Length) { break }
        $rawSize = [int][BitConverter]::ToUInt32($bytes, $sec + 16)
        $rawPtr = [int][BitConverter]::ToUInt32($bytes, $sec + 20)
        $candidate = $rawPtr + 16
        if ($rawPtr -gt 0 -and $rawSize -ge 64 -and $candidate -lt $bytes.Length -and ($certOffset -eq 0 -or $candidate -lt $certOffset)) {
            $targetOffset = $candidate
            break
        }
    }
    if ($targetOffset -lt 0) {
        throw "Unexpected PE section layout for payload tamper: $Path"
    }
    $bytes[$targetOffset] = $bytes[$targetOffset] -bxor 0xFF
    [IO.File]::WriteAllBytes($Path, $bytes)
}

function Prepare-SignedBase([string]$BaseDir) {
    $signed = Join-Path $BaseDir 'signed'
    Expand-Bundle handoff/signed.tar $env:SIGNED_SHA256 $signed
    $manifest = Read-Bundle $signed -Signed
    Trust-PublicKey "$signed/inner.cer"
    $inner = Get-CertThumbprint "$signed/inner.cer"
    $innerSubject = Get-CertSubject "$signed/inner.cer"
    return @{ signed = $signed; manifest = $manifest; inner = $inner; innerSubject = $innerSubject }
}

function Prepare-OverlaidTree([string]$BaseDir, $SignedInfo, [switch]$IncludeUninstaller) {
    $tree = Join-Path $BaseDir 'tree'
    Expand-Bundle handoff/unpacked.tar $env:UNPACKED_SHA256 $tree
    foreach ($item in @($SignedInfo.manifest.files)) {
        if (!$IncludeUninstaller -and $item.path -eq $uninstaller) { continue }
        $dest = Join-Path $tree $item.path
        [void][IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($dest))
        Copy-Item -LiteralPath (Join-Path $SignedInfo.signed $item.path) -Destination $dest -Force
    }
    return $tree
}

$work = Join-Path $env:RUNNER_TEMP "neg-$Case-$([guid]::NewGuid())"
New-Item -ItemType Directory -Path $work -Force | Out-Null
$passed = $false

try {
    switch ($Case) {
        'tamper-installer' {
            $copy = Join-Path $work 'input'
            Copy-Item -Recurse -LiteralPath input -Destination $copy
            $exe = Get-Installer $copy
            if ($env:INSTALLER_THUMBPRINT -cnotmatch '\A[a-f0-9]{40}\z' -or
                (Get-CertThumbprint "$copy/installer.cer") -ne $env:INSTALLER_THUMBPRINT) {
                throw 'Wrong test certificate identity before tamper'
            }
            Trust-PublicKey "$copy/installer.cer"
            $installerSubject = Get-CertSubject "$copy/installer.cer"
            Assert-Signature $exe -Thumbprint $env:INSTALLER_THUMBPRINT -ExpectedSubject $installerSubject
            Flip-PEPayloadByte $exe
            $tamperedHash = (Get-FileHash -LiteralPath $exe).Hash.ToLowerInvariant()
            $report = Get-Content -Raw "$copy/win.json" | ConvertFrom-Json
            $report.sha256 = $tamperedHash
            $report | ConvertTo-Json -Depth 5 | Set-Content -LiteralPath "$copy/win.json"
            Assert-FailsWith 'hash-mismatch' 'Hash mismatch' {
                $null = Get-Installer $copy
            }
            $origSha = $env:INSTALLER_SHA256
            try {
                $env:INSTALLER_SHA256 = $tamperedHash
                $tamperedExe = Get-Installer $copy
                Assert-FailsWith 'signature-invalid' 'signtool failed.*AuthenticodeStatus=HashMismatch' {
                    Assert-Signature $tamperedExe -Thumbprint $env:INSTALLER_THUMBPRINT -ExpectedSubject $installerSubject
                }
            } finally {
                $env:INSTALLER_SHA256 = $origSha
            }
        }
        'tamper-tor' {
            $base = Prepare-SignedBase $work
            $tree = Prepare-OverlaidTree $work $base
            $torPath = Join-Path $tree 'resources/tor/tor.exe'
            Copy-Item -LiteralPath (Join-Path $tree 'resources/elevate.exe') -Destination $torPath -Force
            Assert-FailsWith 'replace-tor' 'Hash mismatch for .*tor\.exe' {
                Assert-Inventory $tree $base.manifest -Thumbprint $base.inner -ExpectedSubject $base.innerSubject
            }
            Remove-Item -LiteralPath $torPath -Force
            Assert-FailsWith 'drop-tor' 'Missing PE files.*resources/tor/tor\.exe' {
                Assert-Inventory $tree $base.manifest -Thumbprint $base.inner -ExpectedSubject $base.innerSubject
            }
        }
        'swap-uninstaller' {
            $base = Prepare-SignedBase $work
            $tree = Prepare-OverlaidTree $work $base -IncludeUninstaller
            $foreignDir = Join-Path $work 'foreign'
            New-Item -ItemType Directory -Path $foreignDir -Force | Out-Null
            $foreignUninstall = Join-Path $foreignDir $uninstaller
            Copy-Item -LiteralPath (Join-Path $base.signed $uninstaller) -Destination $foreignUninstall -Force
            $foreignCert = New-SelfSignedCertificate -Type CodeSigningCert -Subject "CN=Rehearsal-Foreign-$([guid]::NewGuid())" -CertStoreLocation Cert:\CurrentUser\My -KeyExportPolicy NonExportable
            $foreignCer = Join-Path $foreignDir 'foreign.cer'
            Export-Certificate -Cert $foreignCert -FilePath $foreignCer | Out-Null
            Trust-PublicKey $foreignCer
            foreach ($attempt in 1..3) {
                & $tool sign /v /sha1 $foreignCert.Thumbprint /fd SHA256 /tr http://timestamp.acs.microsoft.com /td SHA256 $foreignUninstall | Out-Host
                if ($LASTEXITCODE -eq 0) { break }
                if ($attempt -eq 3) { throw 'Foreign rehearsal signing failed' }
                Start-Sleep -Seconds (5 * $attempt)
            }
            Assert-Signature $foreignUninstall -Thumbprint $foreignCert.Thumbprint -ExpectedSubject $foreignCert.Subject
            Copy-Item -LiteralPath $foreignUninstall -Destination (Join-Path $tree $uninstaller) -Force
            Assert-FailsWith 'hash-mismatch' 'Hash mismatch for .*Uninstall Bitcoin Control Center\.exe' {
                Assert-Inventory $tree $base.manifest -Thumbprint $base.inner -ExpectedSubject $base.innerSubject -Installed
            }
            $mutatedManifest = ($base.manifest | ConvertTo-Json -Depth 5) | ConvertFrom-Json
            foreach ($item in @($mutatedManifest.files)) {
                if ($item.path -eq $uninstaller) {
                    $item.sha256 = (Get-FileHash -LiteralPath $foreignUninstall).Hash.ToLowerInvariant()
                    $item.size = (Get-Item -LiteralPath $foreignUninstall).Length
                }
            }
            Assert-FailsWith 'wrong-signer-thumbprint' 'Wrong signer on .*Uninstall Bitcoin Control Center\.exe' {
                Assert-Inventory $tree $mutatedManifest -Thumbprint $base.inner -ExpectedSubject $base.innerSubject -Installed
            }
            Assert-FailsWith 'wrong-signer-subject' 'Subject mismatch on .*Uninstall Bitcoin Control Center\.exe' {
                Assert-Inventory $tree $mutatedManifest -Thumbprint '' -ExpectedSubject $base.innerSubject -Installed
            }
        }
        'corrupt-manifest' {
            $base = Prepare-SignedBase $work
            $badJsonDir = Join-Path $work 'bad-json'
            Copy-Item -Recurse -LiteralPath $base.signed -Destination $badJsonDir
            Set-Content -LiteralPath "$badJsonDir/manifest.json" -Value '{not valid json'
            Assert-FailsWith 'invalid-json' 'Invalid manifest JSON' {
                $null = Read-Bundle $badJsonDir -Signed
            }
            $badCommitDir = Join-Path $work 'bad-commit'
            Copy-Item -Recurse -LiteralPath $base.signed -Destination $badCommitDir
            $m1 = Get-Content -Raw "$badCommitDir/manifest.json" | ConvertFrom-Json
            $m1.sourceCommit = '0' * 40
            $m1 | ConvertTo-Json -Depth 5 | Set-Content -LiteralPath "$badCommitDir/manifest.json"
            Assert-FailsWith 'wrong-source-commit' 'Wrong build identity' {
                $null = Read-Bundle $badCommitDir -Signed
            }
            $missingNonPeDir = Join-Path $work 'missing-non-pe'
            Copy-Item -Recurse -LiteralPath $base.signed -Destination $missingNonPeDir
            $m2 = Get-Content -Raw "$missingNonPeDir/manifest.json" | ConvertFrom-Json
            $m2.PSObject.Properties.Remove('nonPeFiles')
            $m2 | ConvertTo-Json -Depth 5 | Set-Content -LiteralPath "$missingNonPeDir/manifest.json"
            Assert-FailsWith 'missing-non-pe-field' 'Missing nonPeFiles in manifest' {
                $null = Read-Bundle $missingNonPeDir -Signed
            }
        }
        'corrupt-tar' {
            $badTar = Join-Path $work 'corrupt.tar'
            Copy-Item -LiteralPath handoff/signed.tar -Destination $badTar
            Flip-FileByte $badTar 32
            Assert-FailsWith 'hash-mismatch' 'Hash mismatch' {
                Expand-Bundle $badTar $env:SIGNED_SHA256 (Join-Path $work 'out-hash')
            }
            $garbageTar = Join-Path $work 'garbage.tar'
            [IO.File]::WriteAllBytes($garbageTar, [byte[]](1..2048 | ForEach-Object { 0xFF }))
            $garbageSha = (Get-FileHash -LiteralPath $garbageTar).Hash.ToLowerInvariant()
            Assert-FailsWith 'corrupted-archive' 'Corrupt tar archive' {
                Expand-Bundle $garbageTar $garbageSha (Join-Path $work 'out-corrupt')
            }
            $traversalTar = Join-Path $work 'traversal.tar'
            $stream = [IO.File]::Create($traversalTar)
            try {
                $writer = [System.Formats.Tar.TarWriter]::new($stream, [System.Formats.Tar.TarEntryFormat]::Pax, $true)
                try {
                    $entry = [System.Formats.Tar.PaxTarEntry]::new([System.Formats.Tar.TarEntryType]::RegularFile, '../escape.exe')
                    $entry.DataStream = [IO.MemoryStream]::new([Text.Encoding]::UTF8.GetBytes('bad'))
                    $writer.WriteEntry($entry)
                } finally { $writer.Dispose() }
            } finally { $stream.Dispose() }
            $traversalSha = (Get-FileHash -LiteralPath $traversalTar).Hash.ToLowerInvariant()
            Assert-FailsWith 'unsafe-tar-path' 'Unsafe tar path' {
                Expand-Bundle $traversalTar $traversalSha (Join-Path $work 'out-traversal')
            }
        }
        'extra-pe' {
            $base = Prepare-SignedBase $work
            $tree = Prepare-OverlaidTree $work $base
            Copy-Item -LiteralPath (Join-Path $tree 'resources/elevate.exe') -Destination (Join-Path $tree 'extra-injected.dll') -Force
            Assert-FailsWith 'extra-pe-file' 'Extra PE extra-injected\.dll' {
                Assert-Inventory $tree $base.manifest -Thumbprint $base.inner -ExpectedSubject $base.innerSubject
            }
        }
        'tamper-non-pe' {
            $base = Prepare-SignedBase $work
            $tree = Prepare-OverlaidTree $work $base
            $extraFile = Join-Path $tree 'extra-injected.txt'
            Set-Content -LiteralPath $extraFile -Value 'unexpected'
            Assert-FailsWith 'extra-non-pe' 'Extra file extra-injected\.txt' {
                Assert-Inventory $tree $base.manifest -Thumbprint $base.inner -ExpectedSubject $base.innerSubject
            }
            Remove-Item -LiteralPath $extraFile -Force
            $asarPath = Join-Path $tree 'resources/app.asar'
            Flip-FileByte $asarPath 8
            Assert-FailsWith 'modified-non-pe' 'Hash mismatch for .*app\.asar' {
                Assert-Inventory $tree $base.manifest -Thumbprint $base.inner -ExpectedSubject $base.innerSubject
            }
            Remove-Item -LiteralPath $asarPath -Force
            Assert-FailsWith 'missing-non-pe' 'Missing non-PE files.*resources/app\.asar' {
                Assert-Inventory $tree $base.manifest -Thumbprint $base.inner -ExpectedSubject $base.innerSubject
            }
        }
    }
    $passed = $true
} finally {
    @{ case = $Case; checks = $records.ToArray(); passed = $passed } | ConvertTo-Json -Depth 5 | Set-Content -LiteralPath "evidence/negative-$Case.json"
    if ($env:GITHUB_STEP_SUMMARY) {
        foreach ($r in $records) {
            "- Negative test ``$($r.case)/$($r.subcase)``: rejected as expected (``$($r.actualError)``)" >> $env:GITHUB_STEP_SUMMARY
        }
    }
    Remove-Item -LiteralPath $work -Recurse -Force -ErrorAction SilentlyContinue
}
exit 0
