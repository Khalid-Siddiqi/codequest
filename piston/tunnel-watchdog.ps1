# Keeps the exam website connected to the code runner on this PC.
#
# The free Cloudflare quick tunnel can be dropped by Cloudflare at any time
# (the address then stops working and students get "internal error" on Run).
# This watchdog checks the tunnel every 20 seconds. When it stops answering it
#   1. restarts the tunnel container (which gets a new trycloudflare address),
#   2. checks the new address (with and without the gate password),
#   3. tells Supabase to send student code to the new address.
# Compiling is usually back within about a minute.
#
# start-exam-runner.ps1 opens it automatically in its own window. To start it by
# hand: double-click "Tunnel Watchdog.cmd". stop-exam-runner.ps1 stops it.
# Keep its window open during the exam. Messages are also written to
# piston\watchdog.log.

param([int]$IntervalSeconds = 20)

$ErrorActionPreference = 'Continue'
$PistonDir = $PSScriptRoot
$ProjectDir = Split-Path $PistonDir -Parent
$EnvFile = Join-Path $PistonDir '.env'
$UrlFile = Join-Path $PistonDir '.tunnel-url'   # the address Supabase currently uses
$PidFile = Join-Path $PistonDir '.watchdog.pid'
$LogFile = Join-Path $PistonDir 'watchdog.log'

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

function Test-Docker { $null = docker info --format '{{.ServerVersion}}' 2>$null; return $LASTEXITCODE -eq 0 }

# The address cloudflared has right now (its metrics server answers /quicktunnel).
function Get-TunnelUrl {
  $info = (docker exec piston_gate wget -qO- -T 5 http://tunnel:20241/quicktunnel 2>$null | Out-String).Trim()
  if ($info -match '"hostname"\s*:\s*"([a-z0-9-]+\.trycloudflare\.com)"') { return "https://$($Matches[1])" }
  return $null
}

# Does the public address reach Piston with the password? Checked from inside the
# gate container, so Windows' cache of a failed DNS lookup cannot get in the way.
function Test-Tunnel($url) {
  if (-not $url) { return $false }
  docker exec piston_gate wget -q -O /dev/null -T 10 --header "X-Exam-Token: $token" "$url/api/v2/runtimes" 2>$null | Out-Null
  return $LASTEXITCODE -eq 0
}
# The gate must still refuse requests without the password.
function Test-Refuses($url) {
  docker exec piston_gate wget -q -O /dev/null -T 10 "$url/api/v2/runtimes" 2>$null | Out-Null
  return $LASTEXITCODE -ne 0
}

function Test-Local {
  try { $null = Invoke-RestMethod -Uri 'http://127.0.0.1:2000/api/v2/runtimes' -TimeoutSec 8; return $true } catch { return $false }
}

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

# Get a new tunnel and switch the website to it.
$script:pending = $null
function Repair-Tunnel($oldUrl) {
  Log 'Getting a new tunnel address...' Yellow
  docker restart piston_tunnel 2>&1 | Out-Null
  $new = $null
  for ($i = 0; $i -lt 45 -and -not $new; $i++) {
    Start-Sleep -Seconds 2
    $u = Get-TunnelUrl
    if ($u -and $u -ne $oldUrl) { $new = $u }
  }
  if (-not $new) { Log 'The tunnel did not get a new address.' Red; return $false }
  $works = $false
  for ($i = 0; $i -lt 20 -and -not $works; $i++) {
    if (Test-Tunnel $new) { $works = $true } else { Start-Sleep -Seconds 3 }
  }
  if (-not $works) { Log "New address $new does not answer." Red; return $false }
  if (-not (Test-Refuses $new)) { Log 'The gate let a request without the password through: NOT using this tunnel. Check piston\gate.' Red; Alarm; return $false }
  if (Set-SupabaseUrl $new) {
    Log "Compiling restored. New address: $new" Green
    return $true
  }
  $script:pending = $new
  return $false
}

Log "Watchdog started (checks every $IntervalSeconds s). Keep this window open during the exam." Cyan
$fails = 0
$repairs = 0
while ($true) {
  if (-not (Test-Docker)) {
    Log 'Docker Desktop is not running! Start it (compiling is down until then).' Red
    Alarm
    Start-Sleep -Seconds $IntervalSeconds
    continue
  }

  # A new address is waiting for Supabase (an earlier update failed): retry that first.
  if ($script:pending) {
    if ((Test-Tunnel $script:pending) -and (Set-SupabaseUrl $script:pending)) {
      Log "Compiling restored. New address: $($script:pending)" Green
      $script:pending = $null; $fails = 0; $repairs = 0
    }
    Start-Sleep -Seconds $IntervalSeconds
    continue
  }

  $current = Read-CurrentUrl
  $live = Get-TunnelUrl

  if (-not $current) {
    # No record of the address Supabase uses (first run): adopt the live one if it works.
    if ($live -and (Test-Tunnel $live) -and (Test-Refuses $live) -and (Set-SupabaseUrl $live)) {
      Log "Website set to the current tunnel: $live" Green
      continue
    }
  } elseif ($live -and $live -ne $current -and (Test-Tunnel $live) -and (Test-Refuses $live)) {
    # cloudflared reconnected by itself with a different address: follow it.
    Log "The tunnel changed address by itself: $live" Yellow
    if (Set-SupabaseUrl $live) { Log 'Website updated to the new address.' Green; $fails = 0 }
    Start-Sleep -Seconds $IntervalSeconds
    continue
  }

  if ($current -and (Test-Tunnel $current)) {
    if ($fails -gt 0) { Log 'Tunnel answers again.' Green }
    $fails = 0
    $repairs = 0
    Start-Sleep -Seconds $IntervalSeconds
    continue
  }

  $fails++
  if ($fails -lt 2) {
    Log 'Tunnel check failed, checking again in 5 s...' Yellow
    Start-Sleep -Seconds 5
    continue
  }

  Log 'TUNNEL DOWN: students cannot run code. Repairing...' Red
  Alarm
  if (-not (Test-Local)) {
    Log 'Piston does not answer on this PC either: starting the containers.' Yellow
    Push-Location $PistonDir
    docker compose --profile exam up -d 2>&1 | Out-Null
    Pop-Location
    Start-Sleep -Seconds 15
  }
  if (Repair-Tunnel $current) {
    $fails = 0
    $repairs = 0
  } else {
    $repairs++
    if ($repairs -ge 2) {
      # Seen on 2026-12-22: after a while the containers could not reach Cloudflare
      # at all until Docker Desktop was restarted.
      Log 'Two repairs failed: restarting Docker Desktop (about 1 minute)...' Yellow
      docker desktop restart 2>&1 | Out-Null
      for ($i = 0; $i -lt 90 -and -not (Test-Docker); $i++) { Start-Sleep -Seconds 2 }
      Push-Location $PistonDir
      docker compose --profile exam up -d 2>&1 | Out-Null
      Pop-Location
      Start-Sleep -Seconds 15
      $repairs = 0
    }
    Start-Sleep -Seconds 10
  }
}
