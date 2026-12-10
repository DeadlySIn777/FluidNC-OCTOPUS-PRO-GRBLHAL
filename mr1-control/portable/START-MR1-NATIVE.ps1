param([string]$SourceRoot)

$ErrorActionPreference = 'Stop'
$NativeMode = if ($SourceRoot) { 'source' } else { 'package' }
$NativeRoot = [IO.Path]::GetFullPath($(if ($SourceRoot) { $SourceRoot } else { $PSScriptRoot }))
if ($SourceRoot) {
  $NativeNode = Get-Command node.exe -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
  if (!$NativeNode) { throw 'Install Node.js 24, open a new terminal, then reopen START-MR1-SOURCE.cmd.' }
  $NativeRuntime = $NativeNode.Source
} else {
  $NativeRuntime = Join-Path $NativeRoot 'runtime\node.exe'
}
$NativeServer = Join-Path $NativeRoot 'service\native-server.mjs'
$NativeCheck = Join-Path $NativeRoot 'tools\check-installation.mjs'
$NativeUrl = 'http://127.0.0.1:5174/start.html?native=1'
$NativeStateUrl = 'http://127.0.0.1:5174/api/state'
$NativeLogs = Join-Path $env:LOCALAPPDATA 'MR1-Control\logs'
if (!(Test-Path -LiteralPath $NativeRuntime -PathType Leaf) -or !(Test-Path -LiteralPath $NativeServer -PathType Leaf) -or !(Test-Path -LiteralPath $NativeCheck -PathType Leaf)) {
  throw 'Application files are missing. Restore the complete source checkout or extract the complete Windows MR1 Native package into a new folder.'
}
$NativeVersion = & $NativeRuntime --version
if ($LASTEXITCODE -ne 0 -or $NativeVersion -notmatch '^v24\.') {
  throw 'MR1 requires Node.js 24. Select Node.js 24 for source, or re-extract a complete Windows native package.'
}
$NativeCheckArgs = @($NativeCheck)
if ($NativeMode -eq 'package') { $NativeCheckArgs += '--package' }
& $NativeRuntime @NativeCheckArgs
if ($LASTEXITCODE -ne 0) { throw 'Installation check failed. Follow the actions printed above, then reopen this launcher.' }

function Assert-NativeState($State) {
  if ($State -and $State.protocol -ne 'mr1-native-control-v1') {
    throw 'Port 5174 is occupied by another service. Close that service before launching MR1.'
  }
  if ($State -and $State.installationRoot -ne $NativeRoot) {
    throw 'A different MR1 build is already running on port 5174. Stop that build before launching this installation.'
  }
}

try { $NativeState = Invoke-RestMethod -Uri $NativeStateUrl -TimeoutSec 2 } catch { $NativeState = $null }
Assert-NativeState $NativeState
if (!$NativeState) {
  New-Item -ItemType Directory -Path $NativeLogs -Force | Out-Null
  $NativeProcess = Start-Process -FilePath $NativeRuntime -ArgumentList ('"{0}"' -f $NativeServer) -WorkingDirectory $NativeRoot -WindowStyle Hidden -PassThru -RedirectStandardOutput (Join-Path $NativeLogs 'native.stdout.log') -RedirectStandardError (Join-Path $NativeLogs 'native.stderr.log')
  for ($Attempt = 0; $Attempt -lt 40; $Attempt++) {
    Start-Sleep -Milliseconds 250
    try { $NativeState = Invoke-RestMethod -Uri $NativeStateUrl -TimeoutSec 1 } catch { $NativeState = $null }
    Assert-NativeState $NativeState
    if ($NativeState.protocol -eq 'mr1-native-control-v1') { break }
    if ($NativeProcess.HasExited) { throw ('MR1 service stopped. See ' + (Join-Path $NativeLogs 'native.stderr.log')) }
  }
  if ($NativeState.protocol -ne 'mr1-native-control-v1') { throw 'MR1 did not start. Inspect the logs in LocalAppData\MR1-Control\logs.' }
}
Start-Process $NativeUrl
Write-Host 'MR1 Wire / Setup / Cut is running locally. No USB controller connects automatically.'
Write-Host ('Logs: ' + $NativeLogs)
