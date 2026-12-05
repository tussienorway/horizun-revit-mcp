<#
.SYNOPSIS
    1-klikks launcher for Horizun Revit MCP -> ChatGPT (Windows 11)
    Starter Streamable HTTP + OAuth 2.0-bridgen og Cloudflare Tunnel.

.EXAMPLE
    .\scripts\chatgpt-quick-tunnel.ps1
    .\scripts\chatgpt-quick-tunnel.ps1 -Port 8787 -AutoApprove
    .\scripts\chatgpt-quick-tunnel.ps1 -TunnelToken "<cloudflare-named-tunnel-token>"
#>
[CmdletBinding()]
param(
    [int]$Port = 8787,
    [string]$ServerPath = "",
    [string]$TunnelToken = "",
    [switch]$AutoApprove,
    [switch]$NoAuth
)

$ErrorActionPreference = "Stop"

function Resolve-HorizunExe {
    param([string]$ExplicitPath)
    if ($ExplicitPath -and (Test-Path $ExplicitPath)) {
        return (Resolve-Path $ExplicitPath).Path
    }
    $defaultPath = Join-Path $env:LOCALAPPDATA "Programs\Horizun\MCP\server\horizun-mcp.exe"
    if (Test-Path $defaultPath) {
        return $defaultPath
    }
    throw "Fant ikke horizun-mcp.exe på '$defaultPath'. Installer Horizun Revit MCP først, eller bruk -ServerPath."
}

function Ensure-Command {
    param(
        [string]$Cmd,
        [string]$WingetId,
        [string]$DisplayName
    )
    if (Get-Command $Cmd -ErrorAction SilentlyContinue) {
        return
    }
    Write-Host "$DisplayName er ikke installert. Prøver å installere via winget..." -ForegroundColor Yellow
    if (-not (Get-Command winget -ErrorAction SilentlyContinue)) {
        throw "$DisplayName mangler og winget er ikke tilgjengelig. Installer $DisplayName manuelt og prøv igjen."
    }
    winget install --id $WingetId --silent --accept-package-agreements --accept-source-agreements
    $env:Path = [System.Environment]::GetEnvironmentVariable("Path", "Machine") + ";" + [System.Environment]::GetEnvironmentVariable("Path", "User")
    if (-not (Get-Command $Cmd -ErrorAction SilentlyContinue)) {
        throw "Installerte $DisplayName, men '$Cmd' finnes ikke i PATH ennå. Start PowerShell på nytt og kjør skriptet igjen."
    }
}

$repoRoot = Split-Path -Parent $PSScriptRoot
$bridgeScript = Join-Path $repoRoot "integrations\chatgpt-bridge\server.mjs"
if (-not (Test-Path $bridgeScript)) {
    throw "Fant ikke bridge-skriptet på $bridgeScript"
}

$horizunExe = Resolve-HorizunExe -ExplicitPath $ServerPath
Ensure-Command -Cmd "node" -WingetId "OpenJS.NodeJS.LTS" -DisplayName "Node.js LTS"
Ensure-Command -Cmd "cloudflared" -WingetId "Cloudflare.cloudflared" -DisplayName "Cloudflare Tunnel (cloudflared)"

Write-Host ""
Write-Host "Starter Horizun Revit MCP Bridge..." -ForegroundColor Cyan
Write-Host "  Revit MCP : $horizunExe"
Write-Host "  Lokal port: $Port"

$bridgeArgs = @($bridgeScript, "--port", "$Port", "--server", $horizunExe)
if ($AutoApprove) { $bridgeArgs += "--auto-approve" }
if ($NoAuth) { $bridgeArgs += "--no-auth" }

$bridgeOutLog = Join-Path $env:TEMP "horizun-bridge-err.log"
if (Test-Path $bridgeOutLog) { Remove-Item $bridgeOutLog -Force }

$bridgeProc = Start-Process -FilePath "node" -ArgumentList $bridgeArgs -NoNewWindow -PassThru -RedirectStandardError $bridgeOutLog
Start-Sleep -Seconds 1

if ($bridgeProc.HasExited) {
    $errText = if (Test-Path $bridgeOutLog) { Get-Content $bridgeOutLog -Raw } else { "" }
    throw "MCP-bridgen stoppet uventet:`n$errText"
}

$pinLine = (Get-Content $bridgeOutLog -ErrorAction SilentlyContinue | Select-String "PIN-kode" | Select-Object -First 1)

$cfArgs = if ($TunnelToken) {
    @("tunnel", "run", "--token", $TunnelToken)
} else {
    @("tunnel", "--url", "http://127.0.0.1:$Port", "--no-autoupdate")
}

$cfErrLog = Join-Path $env:TEMP "horizun-cloudflared.log"
if (Test-Path $cfErrLog) { Remove-Item $cfErrLog -Force }

$cfProc = Start-Process -FilePath "cloudflared" -ArgumentList $cfArgs -NoNewWindow -PassThru -RedirectStandardError $cfErrLog

try {
    $publicUrl = $null
    if (-not $TunnelToken) {
        Write-Host "Venter på Cloudflare Quick Tunnel URL..." -ForegroundColor Yellow
        for ($i = 0; $i -lt 30; $i++) {
            if ($cfProc.HasExited) { break }
            if (Test-Path $cfErrLog) {
                $content = Get-Content $cfErrLog -Raw -ErrorAction SilentlyContinue
                if ($content -match "(https://[a-zA-Z0-9-]+\.trycloudflare\.com)") {
                    $publicUrl = $Matches[1]
                    break
                }
            }
            Start-Sleep -Milliseconds 500
        }
    }

    Write-Host ""
    Write-Host "============================================================" -ForegroundColor Green
    Write-Host "  KLAR FOR CHATGPT DEVELOPER MODE!" -ForegroundColor Green
    Write-Host "============================================================" -ForegroundColor Green
    if ($publicUrl) {
        Write-Host "  MCP Server URL : $publicUrl/mcp" -ForegroundColor White
    } else {
        Write-Host "  Named Tunnel startet. Bruk ditt konfigurerte domene + /mcp" -ForegroundColor White
    }
    if ($pinLine) {
        Write-Host "  $($pinLine.Line.Trim())" -ForegroundColor Cyan
    }
    Write-Host ""
    Write-Host "  Slik legger du den inn i ChatGPT:" -ForegroundColor Gray
    Write-Host "  1. Åpne ChatGPT -> Settings -> Connectors -> Developer Mode" -ForegroundColor Gray
    Write-Host "  2. Klikk 'Create' / 'Add MCP Server'" -ForegroundColor Gray
    Write-Host "  3. Lim inn URL-en over (med /mcp på slutten)" -ForegroundColor Gray
    Write-Host "  4. Velg OAuth og godkjenn med PIN-koden over" -ForegroundColor Gray
    Write-Host "  Trykk Ctrl+C her når du er ferdig for å lukke tunnelen." -ForegroundColor Gray
    Write-Host "============================================================" -ForegroundColor Green

    while (-not $bridgeProc.HasExited -and -not $cfProc.HasExited) {
        Start-Sleep -Seconds 1
    }
}
finally {
    Write-Host "`nStopper Cloudflare Tunnel og MCP Bridge..." -ForegroundColor Yellow
    if ($cfProc -and -not $cfProc.HasExited) { Stop-Process -Id $cfProc.Id -Force -ErrorAction SilentlyContinue }
    if ($bridgeProc -and -not $bridgeProc.HasExited) { Stop-Process -Id $bridgeProc.Id -Force -ErrorAction SilentlyContinue }
}
