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
  Write-Error "端口 $Port 已被其他程序占用，git-web 不会换端口。"
  exit 1
} catch {
  # connection refused = free
}

$server = Join-Path $PSScriptRoot "server.py"
Start-Process -FilePath "python" -ArgumentList @("`"$server`"", "--port", "$Port") -WindowStyle Hidden | Out-Null

for ($i = 0; $i -lt 20; $i++) {
  Start-Sleep -Milliseconds 150
  if (Test-GitWeb) { exit 0 }
}

Write-Error "git-web 启动失败；请运行：python `"$server`" --port $Port"
exit 1
