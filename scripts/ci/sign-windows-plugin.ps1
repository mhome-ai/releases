# SPDX-License-Identifier: Apache-2.0
param([Parameter(Mandatory=$true)][string]$Path)
$ErrorActionPreference = 'Stop'
$file = Get-Item -LiteralPath $Path
if ($file.Extension -ne '.exe' -or $file.PSIsContainer -or
    ($file.Attributes -band [IO.FileAttributes]::ReparsePoint)) { throw 'Expected a Windows Plugin executable' }
$root = if ($env:CODESIGNTOOL_HOME) { $env:CODESIGNTOOL_HOME } else { 'C:\CodeSignTool' }
$launchers = @(Get-ChildItem -LiteralPath $root -Filter 'CodeSignTool.bat' -Recurse)
if ($launchers.Count -ne 1) { throw 'Expected one CodeSignTool installation' }
$root = $launchers[0].DirectoryName
$jars = @(Get-ChildItem -LiteralPath $root -Filter 'code_sign_tool*.jar' -Recurse)
if ($jars.Count -ne 1) { throw 'Expected one CodeSignTool executable jar' }
Push-Location $root
try {
    & java.exe --class-path $jars[0].FullName "$PSScriptRoot\SignWindowsPlugin.java" $file.FullName
    if ($LASTEXITCODE -ne 0) { throw 'Windows Plugin signing failed' }
} finally { Pop-Location }
$signature = Get-AuthenticodeSignature -LiteralPath $file.FullName
if ($signature.Status -ne 'Valid' -or !$signature.TimeStamperCertificate) {
    throw 'Expected timestamped Windows Plugin Authenticode signature'
}
