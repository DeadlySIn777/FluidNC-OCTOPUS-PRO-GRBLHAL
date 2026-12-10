param([string]$SourceRoot, [switch]$Diagnostics)

$ErrorActionPreference = 'Stop'
$NativeMode = if ($SourceRoot) { 'source' } else { 'package' }
$NativeRoot = [IO.Path]::GetFullPath($(if ($SourceRoot) { $SourceRoot } else { $PSScriptRoot }))
$NativeBase = if ($env:LOCALAPPDATA) { $env:LOCALAPPDATA } else { [Environment]::GetFolderPath('LocalApplicationData') }
$NativeData = Join-Path $NativeBase 'MR1-Control'
$NativeLogs = Join-Path $NativeData 'logs'
$NativeReportRoot = Join-Path $NativeData 'diagnostics'
$NativeAttempt = (Get-Date).ToUniversalTime().ToString('yyyyMMddTHHmmssfffZ') + '-' + [Guid]::NewGuid().ToString('N').Substring(0, 8)
$NativeBootstrapLog = Join-Path $NativeLogs ('launcher-' + $NativeAttempt + '.log')

function Open-NativePage([string]$Address) {
  try { Start-Process -FilePath $Address | Out-Null }
  catch { Write-Host ('Open this address in your browser: ' + $Address) }
}

# This fallback needs no Node.js or application modules. A partial extraction
# still gets a readable recovery page and a local text report.
function Write-NativeFallback([string]$Problem) {
  $NativeRecovery = if ($NativeMode -eq 'package') {
    'Extract the complete Windows MR1 ZIP into a new folder, then open START-MR1-NATIVE.cmd there. The ZIP includes Node.js and its dependencies.'
  } else {
    'Use Node.js 24, then run npm ci and npm run build in mr1-control. If firmware is missing, follow the exact local import instructions in docs/LOCAL-ASSETS.md.'
  }
  $NativeFolder = Join-Path $NativeReportRoot ('launcher-' + $NativeAttempt)
  New-Item -ItemType Directory -Path $NativeFolder -Force | Out-Null
  $NativeTextPath = Join-Path $NativeFolder 'launcher-report.txt'
  $NativeHtmlPath = Join-Path $NativeFolder 'index.html'
  $NativeSavedData = Join-Path $NativeData 'journal\native'
  $NativeText = "MR1 could not start.`r`n`r`n$Problem`r`n`r`n$NativeRecovery`r`n`r`nApplication: $NativeRoot`r`nSaved machine data: $NativeSavedData`r`nLauncher log: $NativeBootstrapLog`r`n`r`nExisting machine profiles and recovery records are kept outside the application folder. Do not delete them to clear a startup error.`r`n"
  [IO.File]::WriteAllText($NativeTextPath, $NativeText, [Text.UTF8Encoding]::new($false))
  $NativeEscaped = [Net.WebUtility]::HtmlEncode($NativeText)
  $NativeHtml = '<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta http-equiv="Content-Security-Policy" content="default-src ''none''; style-src ''unsafe-inline''; base-uri ''none''; form-action ''none''"><title>MR1 startup problem</title><style>body{font:17px/1.55 system-ui,sans-serif;max-width:800px;margin:40px auto;padding:0 20px;color:#182333}pre{font:inherit;white-space:pre-wrap;overflow-wrap:anywhere}a{color:#154c7e}</style></head><body><h1>MR1 could not start</h1><pre>' + $NativeEscaped + '</pre><a href="launcher-report.txt" download="MR1-launcher-report.txt">Save diagnostic report</a></body></html>'
  [IO.File]::WriteAllText($NativeHtmlPath, $NativeHtml, [Text.UTF8Encoding]::new($false))
  Write-Host $NativeText
  Write-Host ('Report: ' + $NativeHtmlPath)
  Open-NativePage ([Uri]::new($NativeHtmlPath).AbsoluteUri)
}

try {
  New-Item -ItemType Directory -Path $NativeLogs -Force | Out-Null
  if ($SourceRoot) {
    $NativeNode = Get-Command node.exe -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
    if (!$NativeNode) { throw 'Node.js 24 was not found. Install or select Node.js 24, open a new terminal, then reopen START-MR1-SOURCE.cmd.' }
    $NativeRuntime = $NativeNode.Source
  } else {
    $NativeRuntime = Join-Path $NativeRoot 'runtime\node.exe'
  }
  $NativeHelper = Join-Path $NativeRoot 'tools\startup-diagnostics.mjs'
  if (!(Test-Path -LiteralPath $NativeRuntime -PathType Leaf)) { throw ('The Node.js runtime is missing: ' + $NativeRuntime) }
  if (!(Test-Path -LiteralPath $NativeHelper -PathType Leaf)) { throw ('Application files are missing: ' + $NativeHelper) }
  $NativeVersion = & $NativeRuntime --version 2> $NativeBootstrapLog
  if ($LASTEXITCODE -ne 0 -or $NativeVersion -notmatch '^v24\.') { throw ('MR1 requires Node.js 24. Detected: ' + ($NativeVersion -join ' ')) }

  Write-Host $(if ($Diagnostics) { 'Checking MR1 and writing a local problem report...' } else { 'Checking this MR1 installation...' })
  $NativeArguments = @($NativeHelper, '--json')
  if ($NativeMode -eq 'package') { $NativeArguments += '--package' }
  if (!$Diagnostics) { $NativeArguments += '--launch' }
  $NativeJson = & $NativeRuntime @NativeArguments 2>> $NativeBootstrapLog
  $NativeExit = $LASTEXITCODE
  $NativeRaw = $NativeJson -join "`n"
  if ([string]::IsNullOrWhiteSpace($NativeRaw)) {
    $NativeFailureLog = (Get-Content -LiteralPath $NativeBootstrapLog -Tail 30 -ErrorAction SilentlyContinue) -join "`n"
    throw ('The startup helper could not load. ' + $NativeFailureLog)
  }
  $NativeResult = $NativeRaw | ConvertFrom-Json
  if (!$NativeResult.openUrl) { throw ($NativeResult.summary + ' ' + $NativeResult.error) }
  Write-Host $NativeResult.summary
  foreach ($NativeAction in $NativeResult.actions) { Write-Host ('  ' + $NativeAction) }
  Write-Host ('Saved machine data: ' + $NativeResult.storage.dataDirectory)
  Write-Host ('Logs: ' + $NativeResult.storage.logsDirectory)
  if ($NativeResult.report.json) { Write-Host ('Diagnostic export: ' + $NativeResult.report.json) }
  Open-NativePage $NativeResult.openUrl
  exit $NativeExit
} catch {
  $NativeProblem = $_.Exception.Message
  try { Write-NativeFallback $NativeProblem }
  catch {
    Write-Host ('MR1 could not start: ' + $NativeProblem)
    Write-Host ('A report could not be saved: ' + $_.Exception.Message)
    Write-Host 'Extract the complete Windows ZIP into a new writable folder, then reopen START-MR1-NATIVE.cmd.'
    Write-Host ('Existing machine data remains at: ' + (Join-Path $NativeData 'journal\native'))
  }
  exit 1
}
