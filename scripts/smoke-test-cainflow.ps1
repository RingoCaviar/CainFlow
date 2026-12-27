param(
  [ValidateSet("source", "release")]
  [string]$Mode = "source",
  [string]$Python = "python",
  [string]$ZipPath = "",
  [int]$StartupTimeoutSeconds = 45,
  [switch]$PauseOnExit,
  [switch]$PauseOnFailure,
  [switch]$NoPause
)

$ErrorActionPreference = "Stop"

. (Join-Path (Split-Path -Parent $PSCommandPath) "script-ui.ps1")

function Write-Step {
  param([string]$Message)
  Write-Host ""
  Write-Host "==> $Message" -ForegroundColor Cyan
}

function Resolve-RepoRoot {
  $scriptDir = Split-Path -Parent $PSCommandPath
  return (Resolve-Path (Join-Path $scriptDir "..")).Path
}

function Remove-PathIfExists {
  param([string]$Path)
  if (Test-Path -LiteralPath $Path) {
    $resolvedTarget = (Resolve-Path -LiteralPath $Path).Path
    $resolvedTemp = (Join-Path (Resolve-RepoRoot) '.scratch\smoke-runs')
    $targetParent = Split-Path -Parent $resolvedTarget
    $targetName = Split-Path -Leaf $resolvedTarget
    if (![string]::Equals($targetParent, $resolvedTemp, [System.StringComparison]::OrdinalIgnoreCase) -or
        $targetName -notmatch '^cainflow-(?:source-)?smoke-[0-9a-f]{32}$') {
      throw "Refusing to remove a path outside this smoke test's temporary directories: $resolvedTarget"
    }
    for ($attempt = 0; $attempt -lt 6; $attempt++) {
      try {
        Remove-Item -LiteralPath $resolvedTarget -Recurse -Force
        break
      } catch {
        if ($attempt -eq 5) { throw }
        Start-Sleep -Milliseconds 200
      }
    }
  }
}

function Read-LogTail {
  param(
    [string]$Path,
    [int]$MaxLines = 40
  )

  if (!(Test-Path -LiteralPath $Path -PathType Leaf)) {
    return ""
  }

  try {
    $lines = Get-Content -LiteralPath $Path -ErrorAction SilentlyContinue
    if ($null -eq $lines) {
      return ""
    }

    return (($lines | Select-Object -Last $MaxLines) -join [Environment]::NewLine).Trim()
  } catch {
    return ""
  }
}

function Format-DiagnosticText {
  param(
    [string]$Text,
    [int]$MaxChars = 1500
  )

  $normalized = if ($null -eq $Text) { "" } else { [string]$Text }
  $normalized = $normalized.Trim()
  if ([string]::IsNullOrWhiteSpace($normalized)) {
    return ""
  }

  $normalized = $normalized -replace "\r?\n", " | "
  if ($normalized.Length -le $MaxChars) {
    return $normalized
  }

  return $normalized.Substring(0, $MaxChars - 3) + "..."
}

function Get-SmokeFailureDetails {
  param(
    [System.Diagnostics.Process]$Process,
    [string]$StdoutPath,
    [string]$StderrPath
  )

  $details = @()

  if ($Process) {
    try {
      $Process.Refresh()
      if ($Process.HasExited) {
        $details += "Background launcher exited with code $($Process.ExitCode)."
      } else {
        $details += "Background launcher is still running (PID $($Process.Id))."
      }
    } catch {
      $details += "Background launcher state could not be read."
    }
  }

  $stdoutTail = Format-DiagnosticText (Read-LogTail -Path $StdoutPath)
  if ($stdoutTail) {
    $details += "stdout tail: $stdoutTail"
  }

  $stderrTail = Format-DiagnosticText (Read-LogTail -Path $StderrPath)
  if ($stderrTail) {
    $details += "stderr tail: $stderrTail"
  }

  return ($details -join " ")
}

function Stop-CainFlowProcessTree {
  param([System.Diagnostics.Process]$Process)

  if (!$Process -or $Process.HasExited) { return }
  # Windows PowerShell 5 has no Kill(true). Keep process handles, never kill by port.
  try {
    $children = Get-CimInstance Win32_Process -Filter "ParentProcessId = $($Process.Id)" -ErrorAction Stop
    foreach ($child in $children) {
      $candidate = Get-Process -Id $child.ProcessId -ErrorAction SilentlyContinue
      if (!$candidate) { continue }
      try {
        $null = $candidate.Handle
        if (!$Process.HasExited -and $candidate.StartTime -ge $Process.StartTime -and
            [Math]::Abs(($candidate.StartTime - $child.CreationDate).TotalMilliseconds) -lt 5) {
          Stop-CainFlowProcessTree -Process $candidate
        }
      } finally {
        $candidate.Dispose()
      }
    }
  } finally {
    if (!$Process.HasExited) { $Process.Kill() }
    if (!$Process.WaitForExit(5000)) { throw "Smoke process did not exit: $($Process.Id)" }
  }
}

function Start-BackgroundProcess {
  param(
    [string]$WorkingDirectory,
    [string]$CommandPath,
    [string[]]$CommandArguments,
    [string]$StdoutPath,
    [string]$StderrPath
  )

  $runDirectory = Split-Path -Parent $StdoutPath
  $environment = @{
    CAINFLOW_DATA_DIR = Join-Path $runDirectory 'data'
    CAINFLOW_WORKFLOWS_DIR = Join-Path $runDirectory 'workflows'
    CAINFLOW_EXPORTS_DIR = Join-Path $runDirectory 'exports'
    CAINFLOW_LOG_DIR = Join-Path $runDirectory 'log'
    TEMP = $runDirectory
    TMP = $runDirectory
    PYTHONDONTWRITEBYTECODE = '1'
    CAINFLOW_SKIP_BROWSER_AUTO_OPEN = '1'
    CAINFLOW_SKIP_FATAL_PAUSE = '1'
    CAINFLOW_DESKTOP_SMOKE_MARKER = $null
  }
  $previous = @{}
  try {
    foreach ($name in $environment.Keys) {
      $previous[$name] = [Environment]::GetEnvironmentVariable($name)
      [Environment]::SetEnvironmentVariable($name, $environment[$name])
    }
    return Start-Process `
      -FilePath $CommandPath `
      -ArgumentList $CommandArguments `
      -WorkingDirectory $WorkingDirectory `
      -RedirectStandardOutput $StdoutPath `
      -RedirectStandardError $StderrPath `
      -WindowStyle Hidden `
      -PassThru
  } finally {
    foreach ($name in $previous.Keys) {
      [Environment]::SetEnvironmentVariable($name, $previous[$name])
    }
  }
}

function Wait-ForCainFlowHealthy {
  param(
    [System.Diagnostics.Process]$Process,
    [string]$StdoutPath,
    [string]$StderrPath,
    [int]$TimeoutSeconds
  )

  $deadline = (Get-Date).AddSeconds($TimeoutSeconds)
  $lastError = $null

  while ((Get-Date) -lt $deadline) {
    if ($Process.HasExited) { throw "Smoke server exited before readiness." }
    $output = (Read-LogTail -Path $StdoutPath) + "`n" + (Read-LogTail -Path $StderrPath)
    if ($output -notmatch 'http://127\.0\.0\.1:([1-9]\d{0,4})\b') {
      Start-Sleep -Milliseconds 100
      continue
    }
    $BaseUrl = "http://127.0.0.1:$($Matches[1])/"
    try {
      $response = Invoke-WebRequest -Uri $BaseUrl -UseBasicParsing -TimeoutSec 3
      $content = [string]$response.Content
      if (
        $response.StatusCode -eq 200 `
        -and $content.Contains("CainFlow") `
        -and $content.Contains('id="toolbar"') `
        -and $content.Contains('id="canvas-container"') `
        -and $content.Contains('id="workflow-sidebar"')
      ) {
        return $response
      }
      $lastError = "Received HTTP $($response.StatusCode), but required CainFlow markers were not found."
    } catch {
      $lastError = $_.Exception.Message
    }

    Start-Sleep -Seconds 1
  }

  throw "CainFlow did not become healthy within $TimeoutSeconds seconds. Last error: $lastError"
}

function Invoke-ReleaseMode {
  param(
    [string]$RepoRoot,
    [string]$ResolvedZipPath,
    [int]$TimeoutSeconds
  )

  if (!(Test-Path -LiteralPath $ResolvedZipPath -PathType Leaf)) {
    throw "Release zip not found: $ResolvedZipPath"
  }

  $tempRoot = Join-Path (Join-Path $RepoRoot '.scratch\smoke-runs') ("cainflow-smoke-" + [guid]::NewGuid().ToString("N"))
  $stdoutPath = Join-Path $tempRoot "stdout.log"
  $stderrPath = Join-Path $tempRoot "stderr.log"
  $extractDir = Join-Path $tempRoot "package"
  $process = $null
  $smokeMarker = Join-Path $tempRoot "desktop-ready.txt"

  New-Item -ItemType Directory -Path $extractDir -Force | Out-Null

  try {
    Expand-Archive -LiteralPath $ResolvedZipPath -DestinationPath $extractDir -Force
    $programPath = Join-Path $extractDir "CainFlow.exe"
    if (!(Test-Path -LiteralPath $programPath -PathType Leaf)) {
      throw "CainFlow.exe was not found after extracting the release package."
    }

    $environment = @{
      TEMP = $tempRoot
      TMP = $tempRoot
      CAINFLOW_DESKTOP_SMOKE_MARKER = $smokeMarker
      CAINFLOW_DATA_DIR = $null
      CAINFLOW_WORKFLOWS_DIR = $null
      CAINFLOW_EXPORTS_DIR = $null
      CAINFLOW_LOG_DIR = $null
    }
    $previous = @{}
    try {
      foreach ($name in $environment.Keys) {
        $previous[$name] = [Environment]::GetEnvironmentVariable($name)
        [Environment]::SetEnvironmentVariable($name, $environment[$name])
      }
      $process = Start-Process `
        -FilePath $programPath `
        -WorkingDirectory $extractDir `
        -RedirectStandardOutput $stdoutPath `
        -RedirectStandardError $stderrPath `
        -WindowStyle Hidden `
        -PassThru
    } finally {
      foreach ($name in $previous.Keys) {
        [Environment]::SetEnvironmentVariable($name, $previous[$name])
      }
    }

    $deadline = (Get-Date).AddSeconds($TimeoutSeconds)
    while ((Get-Date) -lt $deadline -and !(Test-Path -LiteralPath $smokeMarker -PathType Leaf)) {
      if ($process.HasExited) {
        throw "CainFlow desktop process exited before its window loaded (code $($process.ExitCode))."
      }
      Start-Sleep -Milliseconds 500
    }
    if (!(Test-Path -LiteralPath $smokeMarker -PathType Leaf)) {
      throw "CainFlow desktop window did not load within $TimeoutSeconds seconds."
    }
    $smokeResult = @(Get-Content -LiteralPath $smokeMarker -Encoding UTF8)
    if ($smokeResult.Count -eq 0 -or $smokeResult[0] -ne "READY") {
      $bootstrapError = if ($smokeResult.Count -gt 1) {
        ($smokeResult | Select-Object -Skip 1) -join " "
      } else {
        "CainFlow did not report application readiness."
      }
      throw "CainFlow application bootstrap failed: $bootstrapError"
    }
    $databasePath = Join-Path $extractDir "data\cainflow.db"
    if (!(Test-Path -LiteralPath $databasePath -PathType Leaf)) {
      throw "CainFlow desktop smoke test did not initialize SQLite: $databasePath"
    }
    $process.WaitForExit(10000) | Out-Null
    if (!$process.HasExited) {
      throw "CainFlow desktop process did not exit after the smoke window closed."
    }
  } catch {
    $details = Get-SmokeFailureDetails -Process $process -StdoutPath $stdoutPath -StderrPath $stderrPath
    if ($details) {
      throw "$($_.Exception.Message) Diagnostics: $details"
    }
    throw
  } finally {
    try { Stop-CainFlowProcessTree -Process $process }
    finally {
      if ($process) { $process.Dispose() }
      Remove-PathIfExists -Path $tempRoot
    }
  }
}

function Invoke-SourceMode {
  param(
    [string]$RepoRoot,
    [string]$PythonCommand,
    [int]$TimeoutSeconds
  )

  $tempRoot = Join-Path (Join-Path $RepoRoot '.scratch\smoke-runs') ("cainflow-source-smoke-" + [guid]::NewGuid().ToString("N"))
  $stdoutPath = Join-Path $tempRoot "stdout.log"
  $stderrPath = Join-Path $tempRoot "stderr.log"
  $process = $null

  New-Item -ItemType Directory -Path $tempRoot -Force | Out-Null

  try {
    $process = Start-BackgroundProcess `
      -WorkingDirectory $RepoRoot `
      -CommandPath $PythonCommand `
      -CommandArguments @("-u", "server.py", "--browser", "--port", "0") `
      -StdoutPath $stdoutPath `
      -StderrPath $stderrPath

    $null = Wait-ForCainFlowHealthy -Process $process -StdoutPath $stdoutPath -StderrPath $stderrPath -TimeoutSeconds $TimeoutSeconds
  } catch {
    $details = Get-SmokeFailureDetails -Process $process -StdoutPath $stdoutPath -StderrPath $stderrPath
    if ($details) {
      throw "$($_.Exception.Message) Diagnostics: $details"
    }
    throw
  } finally {
    try { Stop-CainFlowProcessTree -Process $process }
    finally {
      if ($process) { $process.Dispose() }
      Remove-PathIfExists -Path $tempRoot
    }
  }
}

$repoRoot = $null
$succeeded = $false
$failure = $null
$summaryLines = @()

try {
  $repoRoot = Resolve-RepoRoot

  Write-Step "Running CainFlow smoke test"
  Write-Host "Mode: $Mode"

  if ($Mode -eq "source") {
    Invoke-SourceMode -RepoRoot $repoRoot -PythonCommand $Python -TimeoutSeconds $StartupTimeoutSeconds
    $summaryLines = @(
      "Mode: source",
      "Python command: $Python",
      "Startup timeout: $StartupTimeoutSeconds seconds",
      "CainFlow source smoke test passed"
    )
  } else {
    Invoke-ReleaseMode -RepoRoot $repoRoot -ResolvedZipPath $ZipPath -TimeoutSeconds $StartupTimeoutSeconds
    $summaryLines = @(
      "Mode: release",
      "Release zip: $ZipPath",
      "Startup timeout: $StartupTimeoutSeconds seconds",
      "CainFlow release smoke test passed"
    )
  }

  $succeeded = $true
} catch {
  $failure = $_.Exception
  $summaryLines = @(
    "Mode: $Mode",
    "Startup timeout: $StartupTimeoutSeconds seconds",
    "Error: $($failure.Message)"
  )
  if ($Mode -eq "release" -and $ZipPath) {
    $summaryLines += "Release zip: $ZipPath"
  }
}

Show-ScriptResult `
  -Title "CainFlow smoke test" `
  -Succeeded:$succeeded `
  -SummaryLines $summaryLines `
  -PauseOnExit:$PauseOnExit `
  -PauseOnFailure:$PauseOnFailure `
  -NoPause:$NoPause

if (!$succeeded) {
  exit 1
}
