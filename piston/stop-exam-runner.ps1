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

Push-Location $PistonDir
docker compose --profile exam stop tunnel gate 2>&1 | Out-Null
Pop-Location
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
