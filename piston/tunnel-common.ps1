# Shared by start-exam-runner.ps1, tunnel-watchdog.ps1 and stop-exam-runner.ps1.
# Dot-source it after setting $PistonDir:   . (Join-Path $PistonDir 'tunnel-common.ps1')
#
# The free Cloudflare quick tunnel runs as cloudflared.exe on Windows, NOT in
# Docker: on 2026-12-22 Docker Desktop's network stopped reaching Cloudflare
# while Windows itself still could, and compiling was down for 13 minutes.
# Install once:   winget install Cloudflare.cloudflared
#
# cloudflared forwards https://<random>.trycloudflare.com to the password gate
# (Docker container piston_gate, published on 127.0.0.1:8080 only).
#
# PREFERRED since 2026-12-22: Tailscale Funnel. The free quick tunnel failed several
# times that day (dropped, and later Cloudflare stopped activating new addresses).
# Funnel gives this PC a PERMANENT address (https://<pc>.<tailnet>.ts.net) for the
# same gate. When Tailscale is installed and signed in, the scripts use Funnel;
# otherwise they fall back to the quick tunnel. See the "Public tunnel" functions
# at the end of this file.

$TunnelMetrics = '127.0.0.1:20241'           # cloudflared answers /quicktunnel here
$TunnelLog = Join-Path $PistonDir 'cloudflared.log'
$GateLocal = 'http://127.0.0.1:8080'

function Find-Cloudflared {
  $c = Get-Command cloudflared -ErrorAction SilentlyContinue
  if ($c) { return $c.Source }
  $candidates = @(
    (Join-Path ${env:ProgramFiles(x86)} 'cloudflared\cloudflared.exe'),
    (Join-Path $env:ProgramFiles 'cloudflared\cloudflared.exe'),
    (Join-Path $env:LOCALAPPDATA 'Microsoft\WinGet\Links\cloudflared.exe')
  )
  foreach ($p in $candidates) { if ($p -and (Test-Path $p)) { return $p } }
  return $null
}

# Our cloudflared is recognised by its metrics address on the command line, so a
# cloudflared the user runs for something else is never touched.
function Get-HostTunnelProcess {
  @(Get-CimInstance Win32_Process -Filter "Name='cloudflared.exe'" -ErrorAction SilentlyContinue |
      Where-Object { $_.CommandLine -like "*$TunnelMetrics*" })
}

function Stop-HostTunnel {
  foreach ($p in Get-HostTunnelProcess) { Stop-Process -Id $p.ProcessId -Force -ErrorAction SilentlyContinue }
  Start-Sleep -Seconds 1
}

# Starts a new quick tunnel in the background (no window). It gets a NEW address.
function Start-HostTunnel($exe) {
  Stop-HostTunnel
  Remove-Item $TunnelLog -Force -ErrorAction SilentlyContinue
  $argList = @('tunnel', '--no-autoupdate', '--metrics', $TunnelMetrics, '--logfile', "`"$TunnelLog`"", '--url', $GateLocal)
  Start-Process -FilePath $exe -ArgumentList $argList -WindowStyle Hidden | Out-Null
}

# The address cloudflared has right now, or $null.
function Get-TunnelUrl {
  try {
    $r = Invoke-RestMethod -Uri "http://$TunnelMetrics/quicktunnel" -TimeoutSec 5
    if ($r.hostname -match '^[a-z0-9-]+\.trycloudflare\.com$') { return "https://$($r.hostname)" }
  } catch { }
  return $null
}

# Wait (up to $seconds) for cloudflared to report an address different from $old.
function Wait-TunnelUrl($old, $seconds = 60) {
  for ($i = 0; $i -lt $seconds; $i += 2) {
    $u = Get-TunnelUrl
    if ($u -and $u -ne $old) { return $u }
    Start-Sleep -Seconds 2
  }
  return $null
}

# HTTP status code of GET $url/api/v2/runtimes ('000' = no answer).
# A brand-new trycloudflare name does not resolve for the first seconds, and
# Windows AND public resolvers (1.1.1.1, 8.8.8.8) then cache "does not exist" for
# many minutes. So the name is looked up at trycloudflare.com's own
# (authoritative, never caching) name servers and handed to curl directly.
$script:TryCfNameServers = $null
function Get-TryCfNameServers {
  if (-not $script:TryCfNameServers) {
    try {
      $script:TryCfNameServers = @(Resolve-DnsName trycloudflare.com -Type NS -DnsOnly -ErrorAction Stop |
                                     Where-Object { $_.NameHost } | Select-Object -ExpandProperty NameHost)
    } catch { }
  }
  return $script:TryCfNameServers
}
# Some Cloudflare edge addresses can be unreachable from this PC's internet
# connection (seen 2026-12-22: 104.16.230.132 timed out, 104.16.231.132 worked).
# So every address of the name is tried, and the one that answered is tried first
# next time. Students are not affected: Supabase reaches the tunnel from its own
# network.
$script:GoodEdgeIps = @()
function Get-PublicStatus($url, $token) {
  $hostName = ([uri]$url).Host
  if ($hostName -like '*.ts.net') {
    # Tailscale Funnel: a permanent name, so the normal DNS lookup is fine.
    $curlArgs = @('-s', '-o', 'NUL', '-w', '%{http_code}', '-m', '10')
    if ($token) { $curlArgs += @('-H', "X-Exam-Token: $token") }
    $code = (& curl.exe @curlArgs "$url/api/v2/runtimes" 2>$null | Out-String).Trim()
    if (-not $code) { $code = '000' }
    return $code
  }
  $ips = @()
  foreach ($server in @(Get-TryCfNameServers) + @('1.1.1.1', '8.8.8.8')) {
    if (-not $server -or $ips.Count) { continue }
    try {
      $ips = @(Resolve-DnsName -Name $hostName -Type A -Server $server -DnsOnly -QuickTimeout -ErrorAction Stop |
                 Where-Object { $_.IPAddress } | Select-Object -ExpandProperty IPAddress)
    } catch { }
  }
  # Known-good Cloudflare edge addresses work for any trycloudflare name.
  $try = @($script:GoodEdgeIps) + @($ips | Where-Object { $script:GoodEdgeIps -notcontains $_ }) + @('104.16.231.132', '104.16.230.132')
  $try = @($try | Where-Object { $_ } | Select-Object -Unique)
  foreach ($ip in $try) {
    $curlArgs = @('-s', '-o', 'NUL', '-w', '%{http_code}', '-m', '8', '--resolve', "${hostName}:443:$ip")
    if ($token) { $curlArgs += @('-H', "X-Exam-Token: $token") }
    $curlArgs += "$url/api/v2/runtimes"
    $code = (& curl.exe @curlArgs 2>$null | Out-String).Trim()
    if ($code -and $code -ne '000') {
      $script:GoodEdgeIps = @($ip) + @($script:GoodEdgeIps | Where-Object { $_ -ne $ip })
      return $code
    }
  }
  return '000'
}

function Test-Tunnel($url, $token) { if (-not $url) { return $false }; return (Get-PublicStatus $url $token) -eq '200' }
# The gate must refuse requests without the password.
function Test-Refuses($url) {
  for ($i = 0; $i -lt 3; $i++) {
    $c = Get-PublicStatus $url $null
    if ($c -eq '401' -or $c -eq '403') { return $true }
    if ($c -eq '200') { return $false }   # the gate is open: never use this tunnel
    Start-Sleep -Seconds 2
  }
  return $false
}

# Piston reachable through the gate on this PC (Docker side healthy)?
function Test-Gate($token) {
  try {
    $null = Invoke-RestMethod -Uri "$GateLocal/api/v2/runtimes" -Headers @{ 'X-Exam-Token' = $token } -TimeoutSec 8
    return $true
  } catch { return $false }
}

# ---------------------------------------------------------------------------
# Public tunnel: Tailscale Funnel when available, else the Cloudflare quick tunnel.
# ---------------------------------------------------------------------------
function Find-Tailscale {
  $c = Get-Command tailscale -ErrorAction SilentlyContinue
  if ($c) { return $c.Source }
  foreach ($p in @((Join-Path $env:ProgramFiles 'Tailscale\tailscale.exe'), (Join-Path ${env:ProgramFiles(x86)} 'Tailscale\tailscale.exe'))) {
    if ($p -and (Test-Path $p)) { return $p }
  }
  return $null
}

# Tailscale status as an object, or $null (not installed / not running / not signed in).
function Get-TailscaleState {
  $ts = Find-Tailscale
  if (-not $ts) { return $null }
  try {
    $st = (& $ts status --json 2>$null | Out-String) | ConvertFrom-Json
    if ($st.BackendState -ne 'Running' -or -not $st.Self.DNSName) { return $null }
    return $st
  } catch { return $null }
}

# 'funnel' or 'quick'
function Get-TunnelMode { if (Get-TailscaleState) { return 'funnel' } else { return 'quick' } }

function Get-FunnelUrl {
  $st = Get-TailscaleState
  if (-not $st) { return $null }
  return 'https://' + ($st.Self.DNSName.TrimEnd('.'))
}

# Is Funnel serving the gate right now (configured on port 443 -> 127.0.0.1:8080)?
function Test-FunnelOn {
  $ts = Find-Tailscale
  if (-not $ts) { return $false }
  $out = (& $ts funnel status 2>$null | Out-String)
  return ($out -match '127\.0\.0\.1:8080' -and $out -match '(?i)funnel on')
}

# Starts (or restarts) the public tunnel. Returns its URL or $null.
# Funnel: the URL never changes. Quick tunnel: a new random URL each time.
function Start-PublicTunnel($oldUrl) {
  if ((Get-TunnelMode) -eq 'funnel') {
    Stop-HostTunnel   # a quick tunnel is not needed any more
    if (Test-FunnelOn) { return Get-FunnelUrl }
    # 'funnel --bg' can wait forever for a browser click (first use: Funnel not yet
    # enabled for the tailnet), so it runs hidden and is stopped after 25 s.
    $ts = Find-Tailscale
    $outFile = Join-Path $env:TEMP 'codequest-funnel.out'
    $errFile = Join-Path $env:TEMP 'codequest-funnel.err'
    $p = Start-Process -FilePath $ts -ArgumentList @('funnel', '--bg', '8080') -WindowStyle Hidden -PassThru `
           -RedirectStandardOutput $outFile -RedirectStandardError $errFile
    for ($i = 0; $i -lt 25 -and -not (Test-FunnelOn); $i++) { Start-Sleep -Seconds 1 }
    if (-not $p.HasExited) { Stop-Process -Id $p.Id -Force -ErrorAction SilentlyContinue }
    if (Test-FunnelOn) { return Get-FunnelUrl }
    $msg = (Get-Content $outFile, $errFile -Raw -ErrorAction SilentlyContinue) -join "`n"
    $link = [regex]::Match($msg, 'https://login\.tailscale\.com/\S+').Value
    if ($link) { Write-Host "Funnel must be enabled once: open $link and click Enable, then run this again." -ForegroundColor Yellow }
    elseif ($msg.Trim()) { Write-Host "tailscale funnel said: $($msg.Trim())" -ForegroundColor Yellow }
    return $null
  }
  $exe = Find-Cloudflared
  if (-not $exe) { return $null }
  Start-HostTunnel $exe
  return Wait-TunnelUrl $oldUrl 90
}

# The public URL in use right now, or $null.
function Get-PublicUrl {
  if ((Get-TunnelMode) -eq 'funnel') { if (Test-FunnelOn) { return Get-FunnelUrl } else { return $null } }
  return Get-TunnelUrl
}

# Is the tunnel program running at all?
function Test-PublicTunnelRunning {
  if ((Get-TunnelMode) -eq 'funnel') { return Test-FunnelOn }
  return @(Get-HostTunnelProcess).Count -gt 0
}

function Stop-PublicTunnel {
  $ts = Find-Tailscale
  if ($ts) { & $ts funnel reset 2>&1 | Out-Null }
  Stop-HostTunnel
}
