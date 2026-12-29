#requires -Version 5.1
# Launch the local HENPRI Web native prototype in the default browser.
# The server binds to 127.0.0.1 only. Press Ctrl+C in this window to stop it.
$ErrorActionPreference = 'Stop'
$web = Split-Path -Parent $MyInvocation.MyCommand.Path
$site = Join-Path $web 'site'
if (-not (Test-Path (Join-Path $site 'index.html'))) {
    throw 'The site is not assembled yet. Run web\build.ps1 first.'
}
$manifest = Join-Path $web 'assets\manifest.json'
if (-not (Test-Path $manifest)) {
    Write-Host '[henpri-web] Online assets are not prepared; hard-linking game data...'
    & python -X utf8 (Join-Path (Split-Path -Parent $web) 'tools\prepare_hosted_assets.py')
    if ($LASTEXITCODE -ne 0) { throw 'prepare_hosted_assets.py failed.' }
}
& python -X utf8 (Join-Path $web 'serve.py') --port 8765 --open
exit $LASTEXITCODE
