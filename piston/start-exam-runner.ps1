# Starts the code runner (Piston) on this PC and connects the exam website to it.
#
# Run it before each exam (and again after the PC restarts):
#   double-click "Start Exam Runner.cmd"   or
#   powershell -ExecutionPolicy Bypass -File piston\start-exam-runner.ps1
#
# What it does:
#   1. checks that Docker Desktop is running
#   2. creates the gate password once (piston\.env, never leaves this PC except to Supabase)
#   3. starts Piston + password gate (Docker) and the free Cloudflare tunnel
#      (Tailscale Funnel if Tailscale is signed in: a permanent address;
#      otherwise cloudflared.exe on Windows; see tunnel-common.ps1)
#   4. installs C/C++ and Python into Piston if they are missing (first run only)
#   5. tests the public tunnel address (with and without the password)
#   6. tells the Supabase server to send all student code to this PC
#
# Requirements: Docker Desktop, Node.js, Tailscale signed in (winget install Tailscale.Tailscale)
# or cloudflared (winget install Cloudflare.cloudflared),
# and `npx supabase login` done once in the project folder.
#
# At the end it opens the tunnel watchdog (tunnel-watchdog.ps1) in its own window,
# which reconnects automatically if Cloudflare drops the free tunnel.
# Use -NoWatchdog to skip that.

param([switch]$NoWatchdog)

$ErrorActionPreference = 'Continue'
# Windows PowerShell 5.1 does not use TLS 1.2 by default; Cloudflare requires it.
[Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
$PistonDir = $PSScriptRoot
$ProjectDir = Split-Path $PistonDir -Parent
$EnvFile = Join-Path $PistonDir '.env'
. (Join-Path $PistonDir 'tunnel-common.ps1')

function Say($text, $color = 'Gray') { Write-Host $text -ForegroundColor $color }
function Fail($text) { Write-Host ''; Write-Host "FAILED: $text" -ForegroundColor Red; exit 1 }

Say ''
Say '=== Starting the exam code runner ===' Cyan

# 1. Docker ------------------------------------------------------------------
$null = docker info --format '{{.ServerVersion}}' 2>$null
if ($LASTEXITCODE -ne 0) {
  Fail 'Docker is not running. Start Docker Desktop, wait until it shows "Engine running", then run this again.'
}
Say '[1/6] Docker is running.' Green

# 2. Gate password -----------------------------------------------------------
$token = $null
if (Test-Path $EnvFile) {
  $line = Get-Content $EnvFile | Where-Object { $_ -match '^GATE_TOKEN=(.+)$' } | Select-Object -First 1
  if ($line) { $token = ($line -replace '^GATE_TOKEN=', '').Trim() }
}
if (-not $token) {
  $bytes = New-Object byte[] 30
  [Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($bytes)
  $token = ([Convert]::ToBase64String($bytes)) -replace '[+/=]', ''
  [IO.File]::WriteAllText($EnvFile, "GATE_TOKEN=$token`n")
  Say '[2/6] Created a new gate password (piston\.env).' Green
} else {
  Say '[2/6] Gate password found.' Green
}

# 3. Containers --------------------------------------------------------------
$mode = Get-TunnelMode
if ($mode -eq 'quick' -and -not (Find-Cloudflared)) {
  Fail 'No tunnel program. Install Tailscale (winget install Tailscale.Tailscale) and sign in, then run this again.'
}
Push-Location $PistonDir
# The old tunnel container (cloudflared inside Docker) is no longer used.
docker rm -f piston_tunnel 2>&1 | Out-Null
docker compose --profile exam up -d 2>&1 | Out-Null
$upOk = $LASTEXITCODE -eq 0
Pop-Location
if (-not $upOk) { Fail 'Could not start the containers. Run: docker compose --profile exam up -d   (in the piston folder) to see the error.' }
Say '[3/6] Piston and gate containers are running.' Green

# Wait for Piston to answer locally
$runtimes = $null
for ($i = 0; $i -lt 60 -and -not $runtimes; $i++) {
  try { $runtimes = Invoke-RestMethod -Uri 'http://127.0.0.1:2000/api/v2/runtimes' -TimeoutSec 5 } catch { Start-Sleep -Seconds 2 }
}
if (-not $runtimes) { Fail 'Piston did not start. Check Docker Desktop (container piston_api).' }

# 4. Languages ---------------------------------------------------------------
function Install-Package($language, $version, $label) {
  Say "      Installing $label into Piston (first time only, this can take several minutes)..." Yellow
  $body = @{ language = $language; version = $version } | ConvertTo-Json
  try {
    Invoke-RestMethod -Method Post -Uri 'http://127.0.0.1:2000/api/v2/packages' -ContentType 'application/json' -Body $body -TimeoutSec 1800 | Out-Null
  } catch { Fail "Could not install $label : $($_.Exception.Message)" }
}
$names = @($runtimes | ForEach-Object { $_.language })
if ($names -notcontains 'c' -or $names -notcontains 'c++') { Install-Package 'gcc' '10.2.0' 'C/C++ (gcc, ~2.8 GB download)' }
if ($names -notcontains 'python') { Install-Package 'python' '3.12.0' 'Python 3.12 (~100 MB download)' }
$runtimes = Invoke-RestMethod -Uri 'http://127.0.0.1:2000/api/v2/runtimes' -TimeoutSec 10
$summary = ($runtimes | Where-Object { $_.language -in @('c', 'c++', 'python') } | ForEach-Object { "$($_.language) $($_.version)" }) -join ', '
Say "[4/6] Languages ready: $summary" Green

# 5. Tunnel address ----------------------------------------------------------
$gateOk = $false
for ($i = 0; $i -lt 20 -and -not $gateOk; $i++) { if (Test-Gate $token) { $gateOk = $true } else { Start-Sleep -Seconds 2 } }
if (-not $gateOk) { Fail 'The password gate does not answer on this PC (container piston_gate). Check Docker Desktop.' }
# Always start a fresh tunnel: an old quick tunnel may already be dead.
$url = Start-PublicTunnel $null
if (-not $url) {
  if ($mode -eq 'funnel') { Fail 'Tailscale Funnel did not start. Run:  tailscale funnel --bg 8080   and follow the link it prints to enable Funnel.' }
  Fail "The Cloudflare tunnel did not start. Check the internet connection and see piston\cloudflared.log."
}
Say "      Tunnel: $(if ($mode -eq 'funnel') { 'Tailscale Funnel (permanent address)' } else { 'Cloudflare quick tunnel (temporary address)' })" Gray

$through = $false
for ($i = 0; $i -lt 30 -and -not $through; $i++) {
  if (Test-Tunnel $url $token) { $through = $true } else { Start-Sleep -Seconds 3 }
}
if (-not $through) { Fail "The tunnel address $url does not answer yet. Wait a minute and run this again." }
if (-not (Test-Refuses $url)) { Fail 'The gate let a request without the password through. Do not use the runner; check piston\gate.' }
Say "[5/6] Tunnel works and is password-protected: $url" Green

# 6. Point the website (Supabase Edge Functions) at this PC -------------------
$refFile = Join-Path $ProjectDir 'supabase\.temp\project-ref'
if (-not (Test-Path $refFile)) { Fail 'This folder is not linked to Supabase. In the project folder run: npx supabase link --project-ref <your-ref>' }
$ref = (Get-Content $refFile -Raw).Trim()
Push-Location $ProjectDir
$out = npx --yes supabase secrets set COMPILER_PROVIDER=piston "PISTON_URL=$url" "PISTON_AUTH_TOKEN=$token" PISTON_AUTH_HEADER=X-Exam-Token PISTON_MAX_RUN_TIMEOUT_MS=15000 PISTON_COMPILE_TIMEOUT_MS=10000 "--remote=$ref" --yes 2>&1 | Out-String
$setOk = $LASTEXITCODE -eq 0
Pop-Location
if (-not $setOk) { Fail "Could not update the Supabase settings. If it mentions login, run 'npx supabase login' in the project folder first.`n$out" }
Say '[6/6] The website now sends student code to this PC.' Green
# The watchdog reads this to know which address the website uses.
Set-Content -Path (Join-Path $PistonDir '.tunnel-url') -Value $url -Encoding ascii

Say ''
Say '=== READY ===' Cyan
Say 'Check: open the admin panel -> Settings -> Compiler connection check -> Test C / C++ / Python.'
Say 'During the exam keep this PC switched on, plugged in, awake, online, and Docker Desktop running.' Yellow
Say 'If the PC restarts or Docker restarts, run this script again (it takes about a minute).' Yellow
Say 'After the exams you can run stop-exam-runner.ps1.'

if (-not $NoWatchdog) {
  Start-Process powershell -ArgumentList '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', "`"$(Join-Path $PistonDir 'tunnel-watchdog.ps1')`""
  Say ''
  Say 'Opened the TUNNEL WATCHDOG window: keep it open during the exam. It reconnects compiling by itself if the tunnel drops.' Cyan
}
