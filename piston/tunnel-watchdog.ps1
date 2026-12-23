# Keeps the exam website connected to the code runner on this PC.
#
# The free Cloudflare quick tunnel (cloudflared.exe, see tunnel-common.ps1) can
# be dropped by Cloudflare at any time; students then get "internal error" on
# Run. This watchdog checks every 20 seconds:
#   - Docker and the password gate answer on this PC (else: start the
#     containers; if that does not help, restart Docker Desktop),
#   - the public tunnel address answers (else: start a new tunnel, check it
#     with and without the gate password, and tell Supabase the new address).
# Compiling is usually back within about a minute.
#
# start-exam-runner.ps1 opens it automatically in its own window. To start it by
# hand: double-click "Tunnel Watchdog.cmd". stop-exam-runner.ps1 stops it.
# Keep its window open during the exam. Messages also go to piston\watchdog.log.

param([int]$IntervalSeconds = 20)

$ErrorActionPreference = 'Continue'
[Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
$PistonDir = $PSScriptRoot
$ProjectDir = Split-Path $PistonDir -Parent
$EnvFile = Join-Path $PistonDir '.env'
$UrlFile = Join-Path $PistonDir '.tunnel-url'   # the address Supabase currently uses
$PidFile = Join-Path $PistonDir '.watchdog.pid'
$LogFile = Join-Path $PistonDir 'watchdog.log'
. (Join-Path $PistonDir 'tunnel-common.ps1')

function Log($text, $color = 'Gray') {
  $line = "$(Get-Date -Format 'yyyy-MM-dd HH:mm:ss')  $text"
  Write-Host $line -ForegroundColor $color
  try { Add-Content -Path $LogFile -Value $line -Encoding utf8 } catch { }
}
function Alarm { try { 1..3 | ForEach-Object { [console]::Beep(880, 250); Start-Sleep -Milliseconds 120 } } catch { } }

# Only one watchdog at a time.
$mutex = New-Object System.Threading.Mutex($false, 'CodeQuestTunnelWatchdog')
if (-not $mutex.WaitOne(0)) {
  Write-Host 'The tunnel watchdog is already running in another window.' -ForegroundColor Yellow
  Start-Sleep -Seconds 5
  exit 0
}
Set-Content -Path $PidFile -Value $PID -Encoding ascii
try { $Host.UI.RawUI.WindowTitle = 'CodeQuest tunnel watchdog - keep this window open during the exam' } catch { }

$token = $null
if (Test-Path $EnvFile) {
  $line = Get-Content $EnvFile | Where-Object { $_ -match '^GATE_TOKEN=(.+)$' } | Select-Object -First 1
  if ($line) { $token = ($line -replace '^GATE_TOKEN=', '').Trim() }
}
if (-not $token) { Log 'No gate password (piston\.env). Run start-exam-runner.ps1 first.' Red; Start-Sleep -Seconds 30; exit 1 }
$refFile = Join-Path $ProjectDir 'supabase\.temp\project-ref'
if (-not (Test-Path $refFile)) { Log 'This folder is not linked to Supabase (supabase\.temp\project-ref missing).' Red; Start-Sleep -Seconds 30; exit 1 }
$ref = (Get-Content $refFile -Raw).Trim()
if ((Get-TunnelMode) -eq 'quick' -and -not (Find-Cloudflared)) {
  Log 'No tunnel program: install Tailscale (winget install Tailscale.Tailscale) and sign in.' Red; Start-Sleep -Seconds 30; exit 1
}

function Test-Docker { $null = docker info --format '{{.ServerVersion}}' 2>$null; return $LASTEXITCODE -eq 0 }

function Read-CurrentUrl {
  if (-not (Test-Path $UrlFile)) { return $null }
  $u = Get-Content $UrlFile -Raw
  if ($u) { return $u.Trim() }
  return $null
}

# Point Supabase at $url. Only PISTON_URL changes; start-exam-runner.ps1 set the rest.
function Set-SupabaseUrl($url) {
  Push-Location $ProjectDir
  $out = npx --yes supabase secrets set "PISTON_URL=$url" "--remote=$ref" --yes 2>&1 | Out-String
  $ok = $LASTEXITCODE -eq 0
  Pop-Location
  if ($ok) {
    Set-Content -Path $UrlFile -Value $url -Encoding ascii
    return $true
  }
  $msg = ($out -split "`n" | Where-Object { $_ -match 'error|login|denied|failed' } | Select-Object -First 2) -join ' '
  Log "Could not update Supabase: $msg  (if it mentions login, run 'npx supabase login' in the project folder)" Red
  return $false
}

function Start-Containers {
  Push-Location $PistonDir
  docker compose --profile exam up -d 2>&1 | Out-Null
  Pop-Location
}

# Start a new tunnel and switch the website to it.
$script:pending = $null
function Repair-Tunnel($oldUrl) {
  Log 'Starting a new tunnel...' Yellow
  $new = Start-PublicTunnel $oldUrl
  if (-not $new) { Log "The tunnel did not start ($(Get-TunnelMode)); internet down? Is Tailscale signed in?" Red; return $false }
  $works = $false
  for ($i = 0; $i -lt 20 -and -not $works; $i++) {
    if (Test-Tunnel $new $token) { $works = $true } else { Start-Sleep -Seconds 3 }
  }
  if (-not $works) { Log "New address $new does not answer." Red; return $false }
  if ($new -eq (Read-CurrentUrl)) { Log "Compiling restored (same address: $new)" Green; return $true }
  if (-not (Test-Refuses $new)) { Log 'Could not confirm that the gate refuses requests without the password: NOT using this tunnel. Check piston\gate.' Red; Alarm; return $false }
  if (Set-SupabaseUrl $new) {
    Log "Compiling restored. New address: $new" Green
    return $true
  }
  $script:pending = $new
  return $false
}

Log "Watchdog started (checks every $IntervalSeconds s). Keep this window open during the exam." Cyan
$fails = 0
$gateFails = 0
while ($true) {
  # 1. Docker side: Piston behind the password gate on this PC.
  if (-not (Test-Docker)) {
    Log 'Docker Desktop is not running! Start it (compiling is down until then).' Red
    Alarm
    Start-Sleep -Seconds $IntervalSeconds
    continue
  }
  if (-not (Test-Gate $token)) {
    $gateFails++
    Log "Piston/gate does not answer on this PC ($gateFails): starting the containers." Red
    Alarm
    Start-Containers
    if ($gateFails -ge 3) {
      Log 'Still no answer: restarting Docker Desktop (about 1 minute)...' Yellow
      docker desktop restart 2>&1 | Out-Null
      for ($i = 0; $i -lt 90 -and -not (Test-Docker); $i++) { Start-Sleep -Seconds 2 }
      Start-Containers
      $gateFails = 0
    }
    Start-Sleep -Seconds 15
    continue
  }
  if ($gateFails -gt 0) { Log 'Piston/gate answers again.' Green; $gateFails = 0 }

  # 2. A new address is waiting for Supabase (an earlier update failed): retry that first.
  if ($script:pending) {
    if ((Test-Tunnel $script:pending $token) -and (Set-SupabaseUrl $script:pending)) {
      Log "Compiling restored. New address: $($script:pending)" Green
      $script:pending = $null; $fails = 0
    } elseif (-not (Test-PublicTunnelRunning)) {
      $script:pending = $null   # that tunnel is gone; make a new one below
    }
    Start-Sleep -Seconds $IntervalSeconds
    continue
  }

  # 3. The public tunnel.
  $current = Read-CurrentUrl
  if (-not (Test-PublicTunnelRunning)) {
    Log 'The tunnel is not running: students cannot run code. Repairing...' Red
    Alarm
    if (-not (Repair-Tunnel $current)) { Start-Sleep -Seconds 10 } else { $fails = 0 }
    continue
  }
  $live = Get-PublicUrl
  if ($live -and $live -ne $current -and (Test-Tunnel $live $token) -and (Test-Refuses $live)) {
    # No record yet, or cloudflared got a different address: point the website at it.
    Log "Tunnel address in use: $live (updating the website)" Yellow
    if (Set-SupabaseUrl $live) { Log 'Website updated.' Green; $fails = 0 }
    Start-Sleep -Seconds $IntervalSeconds
    continue
  }
  if ($current -and (Test-Tunnel $current $token)) {
    if ($fails -gt 0) { Log 'Tunnel answers again.' Green }
    $fails = 0
    Start-Sleep -Seconds $IntervalSeconds
    continue
  }

  $fails++
  if ($fails -lt 3) {
    # A new tunnel costs a short outage, so one lost check is not enough.
    Log "Tunnel check failed ($fails of 3), checking again in 5 s..." Yellow
    Start-Sleep -Seconds 5
    continue
  }
  Log 'TUNNEL DOWN: students cannot run code. Repairing...' Red
  Alarm
  if (Repair-Tunnel $current) { $fails = 0 } else { Start-Sleep -Seconds 10 }
}
