param(
  [string]$TagName = "",
  [string]$Python = "python",
  [string]$Node = "node",
  [ValidateRange(1, 16)][int]$BrowserConcurrency = 2,
  [switch]$PauseOnExit,
  [switch]$PauseOnFailure,
  [switch]$NoPause
)

$ErrorActionPreference = "Stop"

. (Join-Path (Split-Path -Parent $PSCommandPath) "script-ui.ps1")
. (Join-Path (Split-Path -Parent $PSCommandPath) "release-progress.ps1")

function Write-Step {
  param([string]$Message)
  Write-Host ""
  Write-Host "==> $Message" -ForegroundColor Cyan
}

function Resolve-RepoRoot {
  $scriptDir = Split-Path -Parent $PSCommandPath
  return (Resolve-Path (Join-Path $scriptDir "..")).Path
}

function Get-AppVersionNumber {
  param([string]$RepoRoot)

  $constantsPath = Join-Path $RepoRoot "js\core\constants.js"
  if (!(Test-Path -LiteralPath $constantsPath -PathType Leaf)) {
    throw "App version source not found: $constantsPath"
  }

  $content = Get-Content -LiteralPath $constantsPath -Raw -Encoding UTF8
  $match = [regex]::Match($content, "export\s+const\s+APP_VERSION_NUMBER\s*=\s*['""]([^'""]+)['""]")
  if (!$match.Success) {
    throw "APP_VERSION_NUMBER was not found in $constantsPath"
  }

  $version = $match.Groups[1].Value.Trim()
  if ([string]::IsNullOrWhiteSpace($version)) {
    throw "APP_VERSION_NUMBER is empty."
  }

  return $version
}

function Assert-ReleaseTagMatchesVersion {
  param(
    [string]$ResolvedTagName,
    [string]$VersionNumber
  )

  if ([string]::IsNullOrWhiteSpace($ResolvedTagName)) {
    return
  }

  if ($ResolvedTagName -notmatch "^v") {
    Write-Host "Skipping version/tag strict match for non-release tag: $ResolvedTagName" -ForegroundColor DarkYellow
    return
  }

  $expectedTag = "v$VersionNumber"
  if ($ResolvedTagName -ne $expectedTag) {
    throw "Release tag mismatch. Expected $expectedTag from APP_VERSION_NUMBER, got $ResolvedTagName."
  }
}

function Assert-CommandAvailable {
  param([string]$CommandName)

  if (!(Get-Command $CommandName -ErrorAction SilentlyContinue)) {
    throw "Required command was not found in PATH: $CommandName"
  }
}

function Invoke-MediaAssetSafetyGate {
  param([string]$RepoRoot, [string]$PythonCommand)
  $reportPath = Join-Path $RepoRoot "artifacts\media-asset-safety-report.json"
  Push-Location $RepoRoot
  try {
    & $PythonCommand -m backend.services.media_safety_gate --output $reportPath
    if ($LASTEXITCODE -ne 0) { throw "Media asset safety gate failed." }
  } finally { Pop-Location }
}

function Invoke-WorkflowFixtureChecks {
  param([string]$RepoRoot)

  $fixtureRoot = Join-Path $RepoRoot "workflows\regression"
  if (!(Test-Path -LiteralPath $fixtureRoot -PathType Container)) {
    Write-Host "Regression workflow directory not found yet, skipping fixture validation." -ForegroundColor DarkYellow
    return
  }

  Get-ChildItem -LiteralPath $fixtureRoot -Filter *.json -File | ForEach-Object {
    Write-Host "Validating workflow fixture JSON: $($_.Name)"
    $raw = Get-Content -LiteralPath $_.FullName -Raw -Encoding UTF8
    $null = $raw | ConvertFrom-Json
  }
}

$repoRoot = $null
$appVersion = $null
$progressContext = $null
$succeeded = $false
$failure = $null
$summaryLines = @()

function Get-ReleaseProgressFailureText {
  param([string]$Step, [string]$Message)
  $prefix = switch ($Step) {
    "notes" { "版本号或更新说明需要修改。" }
    "tests" { "自动检查没有全部通过。" }
    "safety" { "图片素材或发布文件检查没通过。" }
    "finish" { "发布检查没有通过。" }
    default { "发布检查没有通过。" }
  }
  if ([string]::IsNullOrWhiteSpace($Message)) { return $prefix }
  return "$prefix $Message"
}

try {
  $repoRoot = Resolve-RepoRoot
  $appVersion = Get-AppVersionNumber -RepoRoot $repoRoot

  Write-Step "Resolved repository root"
  Write-Host $repoRoot

  Write-Step "Resolved CainFlow app version"
  Write-Host "APP_VERSION_NUMBER = $appVersion"

  $notesTag = if ([string]::IsNullOrWhiteSpace($TagName)) { "v$appVersion" } else { $TagName }

  Write-Step "Checking required toolchain"
  Assert-CommandAvailable -CommandName $Node
  Write-Host "Node command: $Node"
  Write-Host "Python command: $Python"

  $progressContext = Start-ReleaseProgress -RepoRoot $repoRoot -TagName $notesTag -Node $Node
  Write-Step "Started release progress page"
  Write-Host "Release progress page: $($progressContext.Url)"
  Update-ReleaseProgress -Context $progressContext -Step "notes" -Status "running"
  Assert-ReleaseTagMatchesVersion -ResolvedTagName $TagName -VersionNumber $appVersion
  Assert-CommandAvailable -CommandName $Python

  Write-Step "Validating release notes"
  & (Join-Path $repoRoot "scripts\validate-release-notes.ps1") -TagName $notesTag
  Update-ReleaseProgress -Context $progressContext -Step "tests" -Status "running"

  Write-Step "Running complete regression (all tiers)"
  & (Join-Path $repoRoot "scripts\check-full.ps1") -Python $Python -Node $Node -BrowserConcurrency $BrowserConcurrency -ReportPath $progressContext.ReportPath -ReleaseTag $notesTag
  if ($LASTEXITCODE -ne 0) { throw "Complete regression failed." }
  Update-ReleaseProgress -Context $progressContext -Step "safety" -Status "running"

  Write-Step "Validating regression workflow fixtures"
  Invoke-WorkflowFixtureChecks -RepoRoot $repoRoot
  $fixtureDir = Join-Path $repoRoot "workflows\regression"
  $fixtureResult = if (Test-Path -LiteralPath $fixtureDir -PathType Container) { "passed" } else { "skipped" }
  try {
    & $Node (Join-Path $repoRoot "scripts\release-report.mjs") $notesTag fixtures $fixtureResult | Out-Host
  } catch { Write-Warning $_.Exception.Message }

  Write-Step "Generating Media asset safety report"
  Invoke-MediaAssetSafetyGate -RepoRoot $repoRoot -PythonCommand $Python
  Update-ReleaseProgress -Context $progressContext -Step "finish" -Status "running"
  Update-ReleaseProgress -Context $progressContext -Step "finish" -Status "passed"

  $succeeded = $true
  $summaryLines = @(
    "Repository root: $repoRoot",
    "APP_VERSION_NUMBER: $appVersion",
    "Frontend syntax checks: passed",
    "Complete Node test suite: passed",
    "Backend compile checks: passed",
    "Complete Python test suite: passed",
    "Desktop and SQLite initialization: passed",
    "Media asset safety gate: passed",
    "Regression workflow fixtures: $fixtureResult"
  )
} catch {
  $failure = $_.Exception
  if ($null -ne $progressContext) {
    try {
      Update-ReleaseProgress -Context $progressContext -Step $progressContext.Step -Status "failed" -ErrorMessage (Get-ReleaseProgressFailureText -Step $progressContext.Step -Message $failure.Message)
    } catch { }
  }
  $summaryLines = @(
    "Repository root: $repoRoot",
    "APP_VERSION_NUMBER: $appVersion",
    "Error: $($failure.Message)"
  )
}

try {
  Show-ScriptResult `
    -Title "Release readiness validation" `
    -Succeeded:$succeeded `
    -SummaryLines $summaryLines `
    -PauseOnExit:$PauseOnExit `
    -PauseOnFailure:$PauseOnFailure `
    -NoPause:$NoPause
} finally {
  Stop-ReleaseProgress -Context $progressContext -WaitForBrowserMs 2000
}

if (!$succeeded) {
  exit 1
}
