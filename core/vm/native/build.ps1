# Builds the ViceKit native Luau host (official Luau 0.751 + JSON bridge).
# Requires MSVC Build Tools (vcvars64.bat). No network access is needed.
[CmdletBinding()]
param(
    [string]$Configuration = 'Release'
)

$ErrorActionPreference = 'Stop'
$repoRoot = (Resolve-Path (Join-Path $PSScriptRoot '..\..\..')).Path
$nativeDir = $PSScriptRoot
$buildDir = Join-Path $nativeDir 'build'
$binDir = Join-Path $nativeDir 'bin'
New-Item -ItemType Directory -Force -Path $buildDir, $binDir | Out-Null

$vcvars = $null
$pf86 = ${env:ProgramFiles(x86)}
$pf = $env:ProgramFiles
$vswhere = Join-Path $pf86 'Microsoft Visual Studio\Installer\vswhere.exe'
if (Test-Path $vswhere) {
    $install = & $vswhere -latest -products * -requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64 -property installationPath
    if ($install) {
        $candidate = Join-Path $install 'VC\Auxiliary\Build\vcvars64.bat'
        if (Test-Path $candidate) { $vcvars = $candidate }
    }
}
if (-not $vcvars) {
    $candidates = @(
        (Join-Path $pf86 'Microsoft Visual Studio\18\BuildTools\VC\Auxiliary\Build\vcvars64.bat'),
        (Join-Path $pf 'Microsoft Visual Studio\2022\BuildTools\VC\Auxiliary\Build\vcvars64.bat'),
        (Join-Path $pf 'Microsoft Visual Studio\2022\Community\VC\Auxiliary\Build\vcvars64.bat'),
        (Join-Path $pf 'Microsoft Visual Studio\2022\Professional\VC\Auxiliary\Build\vcvars64.bat'),
        (Join-Path $pf86 'Microsoft Visual Studio\2022\BuildTools\VC\Auxiliary\Build\vcvars64.bat')
    )
    foreach ($candidate in $candidates) {
        if (Test-Path $candidate) { $vcvars = $candidate; break }
    }
}
if (-not $vcvars) {
    throw 'VC++ Build Tools (vcvars64.bat) not found. Install Visual Studio Build Tools with the C++ workload.'
}

$sources = New-Object System.Collections.Generic.List[string]
foreach ($part in @('VM', 'Ast', 'Bytecode', 'Compiler', 'Common')) {
    $srcDir = Join-Path $repoRoot "third_party\luau\$part\src"
    Get-ChildItem -Path $srcDir -Filter '*.cpp' | Sort-Object Name | ForEach-Object {
        $sources.Add($_.FullName)
    }
}
$sources.Add((Join-Path $nativeDir 'vicekit_luau_host.cpp'))

$includes = @(
    (Join-Path $repoRoot 'third_party\luau\VM\include'),
    (Join-Path $repoRoot 'third_party\luau\Ast\include'),
    (Join-Path $repoRoot 'third_party\luau\Bytecode\include'),
    (Join-Path $repoRoot 'third_party\luau\Compiler\include'),
    (Join-Path $repoRoot 'third_party\luau\Common\include'),
    (Join-Path $repoRoot 'third_party')
)

$objDir = Join-Path $buildDir 'obj'
New-Item -ItemType Directory -Force -Path $objDir | Out-Null

$rsp = New-Object System.Collections.Generic.List[string]
$rsp.Add('/nologo')
$rsp.Add('/utf-8')
$rsp.Add('/std:c++17')
$rsp.Add('/EHsc')
$rsp.Add('/MD')
$rsp.Add('/O2')
$rsp.Add('/DNDEBUG')
$rsp.Add('/D_CRT_SECURE_NO_WARNINGS')
$rsp.Add('/D_ITERATOR_DEBUG_LEVEL=0')
$rsp.Add('/wd4244')
$rsp.Add('/wd4267')
$rsp.Add('/wd4996')
$rsp.Add("/Fo$objDir\\")
$rsp.Add("/Fe$(Join-Path $binDir 'vicekit-luau-host.exe')")
foreach ($inc in $includes) { $rsp.Add("/I$inc") }
foreach ($src in $sources) { $rsp.Add("`"$src`"") }
$rspPath = Join-Path $buildDir 'build.rsp'
Set-Content -Path $rspPath -Value $rsp -Encoding ASCII

Write-Host "Building ViceKit Luau host: $($sources.Count) translation units"
$logPath = Join-Path $buildDir 'build.log'
$cmd = "call `"$vcvars`" >nul && cl @`"$rspPath`" > `"$logPath`" 2>&1"
& cmd.exe /c $cmd | Out-Null
$exit = $LASTEXITCODE
$output = if (Test-Path $logPath) { Get-Content -Path $logPath } else { @() }
$output | Where-Object { $_ -match 'error|warning C4(7|1)|fatal' } | Select-Object -First 40 | ForEach-Object { Write-Host $_ }
if ($exit -ne 0) {
    $output | Select-Object -Last 40 | ForEach-Object { Write-Host $_ }
    throw "Native build failed with exit code $exit"
}

$exe = Join-Path $binDir 'vicekit-luau-host.exe'
if (-not (Test-Path $exe)) { throw "Build reported success but $exe is missing" }
$hash = (Get-FileHash -Algorithm SHA256 -Path $exe).Hash
Write-Host "Built $exe ($((Get-Item $exe).Length) bytes, sha256=$hash)"
