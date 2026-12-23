# Disconnects this PC from the exam website after the exams.
#   double-click "Stop Exam Runner.cmd"   or
#   powershell -ExecutionPolicy Bypass -File piston\stop-exam-runner.ps1
#
# Stops the public tunnel and the gate (nothing on this PC is reachable from the
# internet any more) and points the website back to the free public Judge0
# service, so practice runs keep working. Piston itself keeps running locally.

$ErrorActionPreference = 'Continue'
$PistonDir = $PSScriptRoot
$ProjectDir = Split-Path $PistonDir -Parent
. (Join-Path $PistonDir 'tunnel-common.ps1')

# Stop the tunnel watchdog first, or it would bring the tunnel back.
$pidFile = Join-Path $PistonDir '.watchdog.pid'
if (Test-Path $pidFile) {
  $wp = (Get-Content $pidFile -Raw).Trim()
  $proc = Get-CimInstance Win32_Process -Filter "ProcessId=$wp" -ErrorAction SilentlyContinue
  if ($proc -and $proc.CommandLine -like '*tunnel-watchdog*') {
    Stop-Process -Id $wp -Force -ErrorAction SilentlyContinue
    Write-Host 'Tunnel watchdog stopped.' -ForegroundColor Green
  }
  Remove-Item $pidFile -Force -ErrorAction SilentlyContinue
}
Remove-Item (Join-Path $PistonDir '.tunnel-url') -Force -ErrorAction SilentlyContinue

Stop-PublicTunnel   # Tailscale Funnel off and/or quick tunnel stopped
Push-Location $PistonDir
docker compose --profile exam stop gate 2>&1 | Out-Null
Pop-Location
docker rm -f piston_tunnel 2>&1 | Out-Null   # old in-Docker tunnel, if still there
Write-Host 'Tunnel and gate stopped.' -ForegroundColor Green

$ref = (Get-Content (Join-Path $ProjectDir 'supabase\.temp\project-ref') -Raw).Trim()
Push-Location $ProjectDir
npx --yes supabase secrets set COMPILER_PROVIDER=judge0 JUDGE0_URL=https://ce.judge0.com "--remote=$ref" --yes 2>&1 | Out-Null
$ok = $LASTEXITCODE -eq 0
Pop-Location
if ($ok) {
  Write-Host 'The website now uses the public Judge0 service (fine for practice, not for a full exam).' -ForegroundColor Yellow
} else {
  Write-Host "Could not update the Supabase settings (run 'npx supabase login' in the project folder)." -ForegroundColor Red
}
Write-Host 'Run start-exam-runner.ps1 again before the next exam.'
