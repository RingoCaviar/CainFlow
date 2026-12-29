param(
  [string]$Python = "python",
  [string]$Node = "node",
  [ValidateRange(1, 64)][int]$FastConcurrency = 4,
  [ValidateRange(1, 16)][int]$BrowserConcurrency = 2,
  [string]$ReportPath = "",
  [string]$ReleaseTag = "",
  [switch]$NoDashboard,
  [switch]$DryRun
)

$ErrorActionPreference = "Stop"
$runnerArgs = @((Join-Path $PSScriptRoot "run-tests.mjs"), "--mode", "full", "--python", $Python,
  "--fast-concurrency", "$FastConcurrency", "--browser-concurrency", "$BrowserConcurrency")
if (![string]::IsNullOrWhiteSpace($ReportPath)) { $runnerArgs += @("--report", $ReportPath) }
if ($DryRun) { $runnerArgs += "--dry-run" }
if ($NoDashboard) { $runnerArgs += "--no-dashboard" }
if ($ReleaseTag) { $runnerArgs += @("--release-tag", $ReleaseTag) }
& $Node @runnerArgs
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
