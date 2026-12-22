param(
  [int]$Port = 8777
)

$ErrorActionPreference = "Stop"
$health = "http://127.0.0.1:$Port/api/health"

function Test-GitWeb {
  try {
    $r = Invoke-RestMethod -Uri $health -TimeoutSec 1
    return ($r.ok -eq $true -and $r.app -eq "git-web")
  } catch {
    return $false
  }
}

$server = Join-Path $PSScriptRoot "server.py"
if (Test-GitWeb) {
  # Static files update immediately, Python modules only at process start.
  # Never stop an unrelated listener or another checkout.
  $listener = Get-NetTCPConnection -LocalPort $Port -State Listen -LocalAddress "127.0.0.1" |
    Select-Object -First 1
  if (!$listener) { exit 0 }
  $proc = Get-CimInstance Win32_Process -Filter "ProcessId=$($listener.OwningProcess)"
  if (!$proc -or $proc.Name -notin @("python.exe", "pythonw.exe") -or !$proc.CommandLine -or
      !$proc.CommandLine.Replace('/', '\').Contains($server)) { exit 0 }
  $updated = Get-ChildItem -LiteralPath $PSScriptRoot -Filter "*.py" -File |
    Where-Object { $_.LastWriteTimeUtc -gt $proc.CreationDate.ToUniversalTime() }
  if (!$updated) { exit 0 }
  $old = Get-Process -Id $proc.ProcessId
  for ($i = 0; $i -lt 12; $i++) {
    $active = Get-NetTCPConnection -LocalPort $Port -State Established -OwningProcess $old.Id -ErrorAction SilentlyContinue
    if (!$active) { break }
    Start-Sleep -Milliseconds 200
  }
  if ($active) { throw "git-web is busy. Retry the startup script when requests finish." }
  $old.Kill()
  if (!$old.WaitForExit(5000)) { throw "git-web did not stop in time." }
}

# Port is listening but not git-web?  Distinguish from a free port.
try {
  $tcp = New-Object System.Net.Sockets.TcpClient
  $tcp.Connect("127.0.0.1", $Port)
  $tcp.Close()
  Write-Error "Port $Port is already in use by another program; git-web will not switch ports."
  exit 1
} catch {
  # connection refused = free
}

$serverArg = '"' + $server + '"'
$python = (Get-Command python -ErrorAction SilentlyContinue).Source
if (-not $python) {
  Write-Error "python not found in PATH; git-web needs Python 3."
  exit 1
}
& $python -c "import importlib.util,sys;sys.exit(importlib.util.find_spec('win32crypt') is None)"
if ($LASTEXITCODE) {
  & $python -m pip install pywin32
  if ($LASTEXITCODE) { throw "GitWeb local history requires pywin32" }
}
Start-Process -FilePath $python -ArgumentList @($serverArg, "--port", "$Port") -WorkingDirectory $PSScriptRoot -WindowStyle Hidden | Out-Null

# Cold start is ~3.5s (PowerShell + Python imports). 3s was too short and
# made the plugin report failure just before the server became ready.
for ($i = 0; $i -lt 60; $i++) {
  Start-Sleep -Milliseconds 250
  if (Test-GitWeb) { exit 0 }
}

Write-Host ("git-web failed to start; run: python " + $server + " --port " + $Port)
exit 1
