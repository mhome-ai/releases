# SPDX-License-Identifier: Apache-2.0
param([switch]$Prepare)
$ErrorActionPreference = 'Stop'

function Assert-TimestampedSignature([System.IO.FileInfo]$File) {
    $signature = Get-AuthenticodeSignature -LiteralPath $File.FullName
    if ($signature.Status -ne 'Valid') { throw "$($File.Name) signature is $($signature.Status)" }
    if (!$signature.TimeStamperCertificate) { throw "$($File.Name) is missing a timestamp" }
    Write-Output "Valid timestamped Authenticode on $($File.Name)"
}

# Fetch before signing. Use the official archive only as a source of portable
# files, never run its installer or rely on an extractor from the runner PATH.
$work = Join-Path $PWD 'build\windows-verification'
$archive = Join-Path $work '7z2606-x64.exe'
if ($Prepare) {
    New-Item -ItemType Directory -Path $work -Force | Out-Null
    & "$env:SystemRoot\System32\curl.exe" --fail --silent --show-error --location --retry 2 --max-time 90 --output $archive 'https://github.com/ip7z/7zip/releases/download/26.06/7z2606-x64.exe'
    if ($LASTEXITCODE) { throw 'Cannot download the Windows package extractor' }
}
if ((Get-FileHash -LiteralPath $archive -Algorithm SHA256).Hash -ne '9b697f65ecc2d9b0152f5ee96d72dde522a7827690349d9307935dacf40f42ec') {
    throw 'Windows package extractor checksum mismatch'
}
if ($Prepare) { return }

$installers = @(Get-ChildItem -LiteralPath 'tauri\target\release\bundle\nsis' -Filter *.exe -File)
if ($installers.Count -ne 1) { throw 'Expected exactly one NSIS installer' }
Assert-TimestampedSignature $installers[0]

# Tauri restores the unsigned build binary after NSIS packaging. Verify the
# program that the installer will actually write without launching it.
$temp = Join-Path $work ([guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $temp | Out-Null
try {
    & "$env:SystemRoot\System32\tar.exe" -xf $archive -C $temp 7z.exe 7z.dll
    if ($LASTEXITCODE) { throw 'Cannot prepare the Windows package extractor' }
    $payload = Join-Path $temp 'payload'
    & "$temp\7z.exe" x -tNsis -y -bd "-o$payload" $installers[0].FullName app.exe MeowLink.exe uninstall.exe | Out-Null
    if ($LASTEXITCODE) { throw 'Cannot read the NSIS desktop application' }
    $apps = @(Get-ChildItem -LiteralPath $payload -File | Where-Object { $_.Name -in 'app.exe','MeowLink.exe' })
    if ($apps.Count -ne 1) { throw 'Expected exactly one packaged desktop application' }
    Assert-TimestampedSignature $apps[0]
    # NSIS may finish packaging when its uninstaller signing command fails.
    $uninstaller = Get-Item -LiteralPath (Join-Path $payload 'uninstall.exe')
    Assert-TimestampedSignature $uninstaller
} finally {
    Remove-Item -LiteralPath $temp -Recurse -Force
}
