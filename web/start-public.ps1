# Start (or heal) the local HENPRI server and its ngrok public tunnel.
# Safe to run repeatedly: it only starts a process when it is not already alive.
param(
    [int]$Port = 8765
)

$ErrorActionPreference = 'SilentlyContinue'
$web = Split-Path -Parent $MyInvocation.MyCommand.Path
$root = Split-Path -Parent $web
$state = Join-Path $web 'state'
New-Item -ItemType Directory -Force -Path $state | Out-Null

function Test-Listening([int]$p) {
    return [bool](Get-NetTCPConnection -LocalPort $p -State Listen -ErrorAction SilentlyContinue)
}

function Test-PidFileAlive([string]$path) {
    if (-not (Test-Path $path)) { return $false }
    $text = (Get-Content $path -Raw -ErrorAction SilentlyContinue).Trim()
    if (-not $text) { return $false }
    return [bool](Get-Process -Id $text -ErrorAction SilentlyContinue)
}

# 1) local HTTP server (binds 127.0.0.1:8765 only; ngrok is the public edge)
if (-not (Test-Listening $Port)) {
    $python = (Get-Command python.exe -ErrorAction SilentlyContinue).Source
    if (-not $python -and (Test-Path 'C:\Program Files\Python39\python.exe')) {
        $python = 'C:\Program Files\Python39\python.exe'
    }
    if ($python) {
        $p = Start-Process -FilePath $python -ArgumentList @('-X', 'utf8', 'serve.py', '--port', "$Port") `
            -WorkingDirectory $web -WindowStyle Hidden `
            -RedirectStandardOutput (Join-Path $state 'server.out.log') `
            -RedirectStandardError (Join-Path $state 'server.err.log') -PassThru
        Set-Content -LiteralPath (Join-Path $state 'server.pid') -Value $p.Id -Encoding ascii
        for ($i = 0; $i -lt 20; $i++) {
            Start-Sleep -Milliseconds 300
            if (Test-Listening $Port) { break }
        }
    }
}

# 2) ngrok tunnel (reuses the user's existing authtoken config; never prints it)
$ngrok = Join-Path $root 'tools\ngrok\ngrok.exe'
$cfg = Join-Path $env:LOCALAPPDATA 'ngrok\ngrok.yml'
$ngrokPidFile = Join-Path $state 'ngrok.pid'
if ((Test-Path $ngrok) -and (Test-Path $cfg) -and -not (Test-PidFileAlive $ngrokPidFile)) {
    $outLog = Join-Path $state 'ngrok.out.log'
    $errLog = Join-Path $state 'ngrok.err.log'
    $p = Start-Process -FilePath $ngrok -ArgumentList @('http', "$Port", '--config', $cfg, '--log', 'stdout') `
        -WorkingDirectory $root -WindowStyle Hidden `
        -RedirectStandardOutput $outLog -RedirectStandardError $errLog -PassThru
    Set-Content -LiteralPath $ngrokPidFile -Value $p.Id -Encoding ascii
    for ($i = 0; $i -lt 60; $i++) {
        Start-Sleep -Milliseconds 500
        $log = (Get-Content $outLog -Raw -ErrorAction SilentlyContinue) + "`n" +
               (Get-Content $errLog -Raw -ErrorAction SilentlyContinue)
        if ($log -match 'https://[a-z0-9-]+\.ngrok-free\.(?:app|dev)') {
            Set-Content -LiteralPath (Join-Path $state 'public-url.txt') -Value $Matches[0] -Encoding ascii
            break
        }
        if ($p.HasExited) { break }
    }
}
