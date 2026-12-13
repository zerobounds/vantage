# Run on a disposable runner: the packaged app registers its URL protocol on launch.
param([Parameter(Mandatory)][string]$Executable)
$ErrorActionPreference = 'Stop'
$start = [Diagnostics.ProcessStartInfo]::new((Resolve-Path -LiteralPath $Executable).Path)
$start.UseShellExecute = $false
foreach ($name in @($start.Environment.Keys)) {
  if ($name -match 'KEY|SECRET|TOKEN|PASSWORD|^ELECTRON_RUN_AS_NODE$') { $null = $start.Environment.Remove($name) }
}
$root = [IO.Directory]::CreateTempSubdirectory('desktop-startup-').FullName
$process = $null
try {
  $start.WorkingDirectory = $root
  # Chromium can finish navigating to an empty 404 response. Check the archived entry points too.
  $start.Environment['ELECTRON_RUN_AS_NODE'] = '1'
  $start.ArgumentList.Add('-e')
  $start.ArgumentList.Add(@'
const { dirname, join } = require('node:path')
for (const file of ['renderer/welcome.html', 'lib/preload-welcome.cjs', 'lib/welcome/welcome.js']) {
  const path = join(dirname(process.execPath), 'resources', 'app.asar', file)
  if (!require('node:fs').readFileSync(path).length) throw new Error(`Empty Welcome resource: ${file}`)
}
'@)
  $process = [Diagnostics.Process]::Start($start)
  if (-not $process.WaitForExit(30000)) { throw 'Welcome resource check timed out.' }
  if ($process.ExitCode -ne 0) { throw "Cannot read packaged Welcome resources: $($process.ExitCode)" }
  $process.Dispose()
  $process = $null

  $null = $start.Environment.Remove('ELECTRON_RUN_AS_NODE')
  $start.ArgumentList.Clear()
  $start.ArgumentList.Add("--user-data-dir=$(Join-Path $root 'user data')")
  $start.Environment['DSH_HOME'] = Join-Path $root 'home'
  $journal = [IO.Directory]::CreateDirectory((Join-Path $root 'journal')).FullName
  $start.Environment['DSH_DESKTOP_UPDATE_JOURNAL_DIR'] = $journal
  # The Host prints its private loopback URL at startup.
  $start.RedirectStandardOutput = $true
  $start.RedirectStandardError = $true
  $process = [Diagnostics.Process]::Start($start)
  $process.BeginOutputReadLine()
  $process.BeginErrorReadLine()
  $timer = [Diagnostics.Stopwatch]::StartNew()
  # With no account or API key, startup awaits Welcome navigation before recording workspace-ready.
  while ($timer.Elapsed.TotalSeconds -lt 120) {
    if ($process.WaitForExit(250)) { throw "Desktop exited during first launch: $($process.ExitCode)" }
    foreach ($file in Get-ChildItem -LiteralPath $journal -Filter '*.jsonl') {
      $text = [string](Get-Content -LiteralPath $file.FullName -Raw)
      # A concurrent append can leave the last record incomplete.
      if (-not $text.EndsWith("`n")) { continue }
      foreach ($line in $text.Split("`n", [StringSplitOptions]::RemoveEmptyEntries)) {
        $record = $line | ConvertFrom-Json
        if ($record.pid -ne $process.Id) { continue }
        if ($record.event -eq 'workspace-failed') { throw 'Desktop failed to open the initial window.' }
        if ($record.event -eq 'workspace-ready') {
          Write-Output "Desktop $($record.version) completed first launch."
          return
        }
      }
    }
  }
  throw 'Desktop did not complete first launch within 120 seconds.'
} finally {
  if ($null -ne $process) {
    if (-not $process.HasExited) { $process.Kill($true); $process.WaitForExit() }
    $process.Dispose()
  }
  Remove-Item -LiteralPath $root -Recurse -Force
}
