<#
.SYNOPSIS
  Sets up this machine (the laptop) as a harness test worker.

.EXAMPLE
  .\packages\worker\setup.ps1 -Url http://192.168.1.10:4318 -Token <token> -Name laptop
  .\packages\worker\setup.ps1 -Url http://192.168.1.10:4318 -Token <token> -Name laptop -Autostart

  Copy the exact command from the dispatcher UI (Воркеры тестов -> Подключить ноутбук).
  -Autostart registers a scheduled task that starts the worker at logon, in your user session
  (Playwright browsers need a desktop session, so this is a logon task, not a Windows service).
#>
param(
  [Parameter(Mandatory)] [string] $Url,
  [Parameter(Mandatory)] [string] $Token,
  [string] $Name = $env:COMPUTERNAME,
  [int] $Capacity = 2,
  [string] $Browsers = 'chromium',
  [switch] $Autostart
)

$ErrorActionPreference = 'Stop'
$root = Resolve-Path (Join-Path $PSScriptRoot '..\..')
$dir = Join-Path $root '.harness-worker'

function Need($cmd, $hint) {
  if (-not (Get-Command $cmd -ErrorAction SilentlyContinue)) { throw "$cmd not found. $hint" }
}
Need node 'Install Node.js 24+ from https://nodejs.org'
Need git 'Install Git for Windows from https://git-scm.com'
$major = [int]((node -p 'process.versions.node').Split('.')[0])
if ($major -lt 24) { throw "Node $major is too old, 24+ is required" }

Write-Host "Installing harness dependencies in $root"
Push-Location $root
try { npm install --no-audit --no-fund; if ($LASTEXITCODE) { throw 'npm install failed' } } finally { Pop-Location }

Write-Host "Checking $Url"
try {
  Invoke-WebRequest -UseBasicParsing -Uri "$Url/worker/ping" -Headers @{ 'x-worker-token' = $Token } -TimeoutSec 5 | Out-Null
} catch {
  $code = $_.Exception.Response.StatusCode.value__
  if ($code -eq 401) { throw 'The dispatcher refused the token: copy the command again from the UI' }
  if ($code -ne 404) {
    Write-Warning "Cannot reach $Url ($($_.Exception.Message)). Is the dispatcher started with --lan, and is port 4318 allowed in the PC firewall? Settings are saved anyway."
  }
}

New-Item -ItemType Directory -Force $dir | Out-Null
$config = [ordered]@{ url = $Url.TrimEnd('/'); token = $Token; name = $Name; capacity = $Capacity; browsers = $Browsers }
$config | ConvertTo-Json | Out-File -Encoding utf8 (Join-Path $dir 'config.json')
Write-Host "Saved $dir\config.json"

if ($Autostart) {
  $node = (Get-Command node).Source
  $log = Join-Path $dir 'worker.log'
  $script = Join-Path $root 'packages\worker\src\main.ts'
  $cmd = "& '$node' '$script' *>> '$log'"
  $action = New-ScheduledTaskAction -Execute 'powershell.exe' -Argument "-NoProfile -WindowStyle Hidden -Command $cmd" -WorkingDirectory $root
  $trigger = New-ScheduledTaskTrigger -AtLogOn -User $env:USERNAME
  $settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit ([TimeSpan]::Zero) `
    -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1) -StartWhenAvailable
  Register-ScheduledTask -TaskName 'harness-worker' -Action $action -Trigger $trigger -Settings $settings -Force | Out-Null
  Start-ScheduledTask -TaskName 'harness-worker'
  Write-Host "Scheduled task 'harness-worker' registered and started. Log: $log"
  Write-Host "Stop: Stop-ScheduledTask harness-worker    Remove: Unregister-ScheduledTask harness-worker"
} else {
  Write-Host ''
  Write-Host 'Start the worker (keep the window open):'
  Write-Host '  npm run worker'
}
