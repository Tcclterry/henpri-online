#requires -Version 5.1
<#
  Build the HENPRI browser-native prototype (Emscripten -> WebAssembly).

  Usage (from this workspace):
      powershell -NoProfile -ExecutionPolicy Bypass -File .\web\build.ps1

  The build uses only the local toolchain under ..\emsdk and ..\toolchain.
  It never reads or modifies the original game directory.
#>
[CmdletBinding()]
param(
    [switch]$Clean
)

$ErrorActionPreference = 'Stop'
$web = Split-Path -Parent $MyInvocation.MyCommand.Path
$root = Split-Path -Parent $web
$emsdk = Join-Path $root 'emsdk'
$emscripten = Join-Path $emsdk 'upstream\emscripten'
$build = Join-Path $web 'build'
$site = Join-Path $web 'site'
$static = Join-Path $web 'static'

if (-not (Test-Path (Join-Path $emscripten 'emcc.exe'))) {
    throw "Emscripten not found at $emscripten. See README.md for the one-time toolchain setup."
}

$cmake = Join-Path $root 'toolchain\py\cmake\data\bin\cmake.exe'
$ninja = Join-Path $root 'toolchain\py\bin\ninja.exe'
if (-not (Test-Path $cmake)) { $cmake = (Get-Command cmake -ErrorAction Stop).Source }
if (-not (Test-Path $ninja)) { $ninja = (Get-Command ninja -ErrorAction Stop).Source }

$pyDir = (Get-ChildItem (Join-Path $emsdk 'python') -Directory -ErrorAction SilentlyContinue |
    Where-Object { Test-Path (Join-Path $_.FullName 'python.exe') } |
    Select-Object -First 1).FullName
$nodeExe = (Get-ChildItem (Join-Path $emsdk 'node') -Recurse -Filter 'node.exe' -ErrorAction SilentlyContinue |
    Select-Object -First 1).FullName
if (-not $pyDir -or -not $nodeExe) { throw "The emsdk python/node directories are incomplete." }

$env:EMSDK = ($emsdk -replace '\\', '/')
$env:EM_CONFIG = Join-Path $emsdk '.emscripten'
$env:EMSDK_NODE = $nodeExe
$env:EMSDK_PYTHON = Join-Path $pyDir 'python.exe'
$env:PATH = "$emscripten;$pyDir;$(Split-Path -Parent $nodeExe);$(Split-Path -Parent $ninja);$(Split-Path -Parent $cmake);$env:PATH"

if ($Clean -and (Test-Path $build)) {
    $resolved = (Resolve-Path -LiteralPath $build).Path
    if ($resolved -ne $build) { throw "Refusing to clean unexpected path: $resolved" }
    Remove-Item -LiteralPath $build -Recurse -Force
}

$toolchain = Join-Path $emscripten 'cmake\Modules\Platform\Emscripten.cmake'
Write-Host '[henpri-web] Configuring...'
& $cmake -S $web -B $build -G Ninja `
    -DCMAKE_BUILD_TYPE=RelWithDebInfo `
    "-DCMAKE_TOOLCHAIN_FILE=$toolchain" `
    "-DCMAKE_MAKE_PROGRAM=$ninja"
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }

Write-Host '[henpri-web] Building WebAssembly engine...'
& $cmake --build $build --target henpri_web -j 8
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }

$builtSite = Join-Path $build 'site'
if (-not (Test-Path (Join-Path $builtSite 'henpri.wasm'))) {
    throw "henpri.wasm was not produced in $builtSite"
}
New-Item -ItemType Directory -Force -Path $site | Out-Null
Copy-Item -Path (Join-Path $builtSite '*') -Destination $site -Recurse -Force
Copy-Item -Path (Join-Path $static '*') -Destination $site -Recurse -Force

$wasmOpt = Join-Path $emsdk 'upstream\bin\wasm-opt.exe'
if (-not (Test-Path -LiteralPath $wasmOpt)) {
    throw "wasm-opt not found at $wasmOpt"
}
$wasmPath = Join-Path $site 'henpri.wasm'
$strippedPath = Join-Path $site 'henpri.wasm.stripped'
& $wasmOpt $wasmPath -o $strippedPath --strip-debug
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
Move-Item -LiteralPath $strippedPath -Destination $wasmPath -Force

$wasm = Get-Item (Join-Path $site 'henpri.wasm')
$js = Get-Item (Join-Path $site 'henpri.js')
Write-Host ("[henpri-web] Ready: {0}" -f $site)
Write-Host ("[henpri-web] henpri.wasm = {0:N1} MB, henpri.js = {1:N0} KB" -f ($wasm.Length / 1MB), ($js.Length / 1KB))
Write-Host '[henpri-web] Start the local server with:'
Write-Host ("  python -X utf8 `"{0}`" --port 8765" -f (Join-Path $web 'serve.py'))
Write-Host '[henpri-web] Then open http://127.0.0.1:8765/ in desktop Chrome/Edge.'
