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
    Remove-Item -LiteralPath $resolvedTarget -Recurse -Force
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

  if ($Process) {
    try {
      $pending = @($Process.Id)
      $allIds = @()
      while ($pending.Count -gt 0) {
        $parentId = $pending[0]
        $pending = @($pending | Select-Object -Skip 1)
        if ($parentId -in $allIds) { continue }
        $allIds += $parentId
        $children = @(Get-CimInstance Win32_Process -Filter "ParentProcessId = $parentId" -ErrorAction SilentlyContinue)
        $pending += @($children | ForEach-Object { [int]$_.ProcessId })
      }
      @($allIds | Sort-Object -Descending) | ForEach-Object {
        Stop-Process -Id $_ -Force -ErrorAction SilentlyContinue
      }
    } catch {}
  }

  if ($Process -and !$Process.HasExited) {
    try {
      Stop-Process -Id $Process.Id -Force -ErrorAction SilentlyContinue
    } catch {}
  }

  try {
    $listeners = Get-NetTCPConnection -LocalPort 8767 -State Listen -ErrorAction SilentlyContinue
    foreach ($listener in $listeners) {
      if ($listener.OwningProcess) {
        Stop-Process -Id $listener.OwningProcess -Force -ErrorAction SilentlyContinue
      }
    }
  } catch {}
}

function Start-BackgroundProcess {
  param(
    [string]$WorkingDirectory,
    [string]$CommandPath,
    [string[]]$CommandArguments,
    [string]$StdoutPath,
    [string]$StderrPath,
    [string]$DesktopSmokeMarker = ""
  )

  $workingDirectoryLiteral = $WorkingDirectory.Replace("'", "''")
  $commandPathLiteral = $CommandPath.Replace("'", "''")
  $argumentLiteral = if ($CommandArguments.Count -gt 0) {
    ($CommandArguments | ForEach-Object { "'" + $_.Replace("'", "''") + "'" }) -join ", "
  } else {
    ""
  }

  $runPathLiteral = (Split-Path -Parent $StdoutPath).Replace("'", "''")
$bootstrap = @"
`$runDirectory = '$runPathLiteral'
`$env:CAINFLOW_DATA_DIR = Join-Path `$runDirectory 'data'
`$env:CAINFLOW_WORKFLOWS_DIR = Join-Path `$runDirectory 'workflows'
`$env:CAINFLOW_EXPORTS_DIR = Join-Path `$runDirectory 'exports'
`$env:CAINFLOW_LOG_DIR = Join-Path `$runDirectory 'log'
`$env:TEMP = `$runDirectory
`$env:TMP = `$runDirectory
`$env:PYTHONDONTWRITEBYTECODE = '1'
`$env:CAINFLOW_SKIP_BROWSER_AUTO_OPEN = '1'
`$env:CAINFLOW_SKIP_FATAL_PAUSE = '1'
`$env:CAINFLOW_DESKTOP_SMOKE_MARKER = '$($DesktopSmokeMarker.Replace("'", "''"))'
Set-Location -LiteralPath '$workingDirectoryLiteral'
`$commandPath = '$commandPathLiteral'
`$argsList = @($argumentLiteral)
& `$commandPath @argsList
"@

  $encoded = [Convert]::ToBase64String([System.Text.Encoding]::Unicode.GetBytes($bootstrap))

  return Start-Process `
    -FilePath "powershell" `
    -ArgumentList @("-NoProfile", "-ExecutionPolicy", "Bypass", "-EncodedCommand", $encoded) `
    -WorkingDirectory $WorkingDirectory `
    -RedirectStandardOutput $StdoutPath `
    -RedirectStandardError $StderrPath `
    -WindowStyle Hidden `
    -PassThru
}

function Wait-ForCainFlowHealthy {
  param(
    [string]$BaseUrl,
    [int]$TimeoutSeconds
  )

  $deadline = (Get-Date).AddSeconds($TimeoutSeconds)
  $lastError = $null

  while ((Get-Date) -lt $deadline) {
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
    Stop-CainFlowProcessTree -Process $process
    Remove-PathIfExists -Path $tempRoot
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
      -CommandArguments @("server.py", "--browser", "--port", "8767") `
      -StdoutPath $stdoutPath `
      -StderrPath $stderrPath

    $null = Wait-ForCainFlowHealthy -BaseUrl "http://127.0.0.1:8767/" -TimeoutSeconds $TimeoutSeconds
  } catch {
    $details = Get-SmokeFailureDetails -Process $process -StdoutPath $stdoutPath -StderrPath $stderrPath
    if ($details) {
      throw "$($_.Exception.Message) Diagnostics: $details"
    }
    throw
  } finally {
    Stop-CainFlowProcessTree -Process $process
    Remove-PathIfExists -Path $tempRoot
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
