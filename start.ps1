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

if (Test-GitWeb) { exit 0 }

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

$server = Join-Path $PSScriptRoot "server.py"
$serverArg = '"' + $server + '"'
$python = (Get-Command python -ErrorAction SilentlyContinue).Source
if (-not $python) {
  Write-Error "python not found in PATH; git-web needs Python 3."
  exit 1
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
