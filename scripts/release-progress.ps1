function Write-ReleaseProgressState {
  param(
    [Parameter(Mandatory)][string]$StatePath,
    [Parameter(Mandatory)]$Context,
    [Parameter(Mandatory)][string]$Step,
    [string]$Status = "running",
    [string]$ErrorMessage = ""
  )

  $Context.Step = $Step
  $Context.Status = $Status
  $state = [ordered]@{
    tag = $Context.Tag
    startedAt = $Context.StartedAt
    updatedAt = (Get-Date).ToUniversalTime().ToString("o")
    currentStep = $Step
    status = $Status
    error = $ErrorMessage
  }
  $json = $state | ConvertTo-Json -Depth 4
  $temp = "$StatePath.$PID.tmp"
  [System.IO.File]::WriteAllText($temp, $json, [System.Text.UTF8Encoding]::new($false))
  Move-Item -LiteralPath $temp -Destination $StatePath -Force
}

function Start-ReleaseProgress {
  param(
    [Parameter(Mandatory)][string]$RepoRoot,
    [Parameter(Mandatory)][string]$TagName,
    [string]$Node = "node",
    [switch]$NoOpen
  )

  $runtimeDir = Join-Path $RepoRoot (Join-Path ".scratch" "release-progress")
  New-Item -ItemType Directory -Force -Path $runtimeDir | Out-Null
  $statePath = Join-Path $runtimeDir "state.json"
  $reportPath = Join-Path $runtimeDir "runner-report.json"
  $readyFile = Join-Path $runtimeDir "server-ready.json"
  $stdoutLog = Join-Path $runtimeDir "server.out.log"
  $stderrLog = Join-Path $runtimeDir "server.err.log"
  if (Test-Path -LiteralPath $statePath) {
    try {
      $prior = Get-Content -LiteralPath $statePath -Raw -Encoding UTF8 | ConvertFrom-Json
      if ($prior.status -eq "running") {
        & $Node (Join-Path $PSScriptRoot "release-report.mjs") $prior.tag interrupted $statePath $reportPath | Out-Host
      }
    } catch { Write-Warning $_.Exception.Message }
  }
  foreach ($file in @($statePath, $reportPath, $readyFile, $stdoutLog, $stderrLog)) {
    Remove-Item -LiteralPath $file -Force -ErrorAction SilentlyContinue
  }

  $context = [pscustomobject]@{
    Tag = $TagName
    NodeCommand = $Node
    StartedAt = (Get-Date).ToUniversalTime().ToString("o")
    StatePath = $statePath
    ReportPath = $reportPath
    ReadyFile = $readyFile
    Step = "notes"
    Status = "running"
    Process = $null
    Url = ""
  }
  Write-ReleaseProgressState -StatePath $statePath -Context $context -Step "notes" -Status "running"

  $serverScript = Join-Path $RepoRoot (Join-Path "scripts" "release-progress.mjs")
  $pagePath = Join-Path $RepoRoot (Join-Path "release-progress" "index.html")
  $arguments = @(
    $serverScript,
    "serve",
    "--state", $statePath,
    "--report", $reportPath,
    "--page", $pagePath,
    "--ready-file", $readyFile,
    "--parent-pid", "$PID"
  )
  if (!$NoOpen) {
    $arguments += "--open"
  }
  $quote = {
    param([string]$Value)
    if ($Value -match "\s") { return '"' + ($Value -replace '"', '\"') + '"' }
    return $Value
  }
  $startParams = @{
    FilePath = $Node
    ArgumentList = @($arguments | ForEach-Object { & $quote $_ })
    PassThru = $true
    RedirectStandardOutput = $stdoutLog
    RedirectStandardError = $stderrLog
  }
  if ($env:OS -eq "Windows_NT") {
    $startParams.WindowStyle = "Hidden"
  }
  $process = Start-Process @startParams
  $ready = $null
  $deadline = (Get-Date).AddSeconds(15)
  while ($null -eq $ready) {
    if ($process.HasExited) {
      $details = ""
      if (Test-Path -LiteralPath $stderrLog) {
        $details = (Get-Content -LiteralPath $stderrLog -Raw -ErrorAction SilentlyContinue).Trim()
      }
      throw "发布进度服务启动失败。$details"
    }
    if (Test-Path -LiteralPath $readyFile) {
      try {
        $candidate = Get-Content -LiteralPath $readyFile -Raw -Encoding UTF8 | ConvertFrom-Json
        if ($candidate.url) { $ready = $candidate }
      } catch { }
    }
    if ($null -eq $ready) {
      if ((Get-Date) -gt $deadline) {
        Stop-Process -Id $process.Id -Force -ErrorAction SilentlyContinue
        throw "发布进度服务启动超时。"
      }
      Start-Sleep -Milliseconds 100
    }
  }
  $context.Process = $process
  $context.Url = $ready.url
  return $context
}

function Update-ReleaseProgress {
  param(
    [Parameter(Mandatory)]$Context,
    [Parameter(Mandatory)][string]$Step,
    [ValidateSet("running", "passed", "failed")][string]$Status = "running",
    [string]$ErrorMessage = ""
  )
  if ($null -eq $Context) { return }
  Write-ReleaseProgressState -StatePath $Context.StatePath -Context $Context -Step $Step -Status $Status -ErrorMessage $ErrorMessage
  try {
    & $Context.NodeCommand (Join-Path $PSScriptRoot "release-report.mjs") $Context.Tag state $Context.StatePath $Context.ReportPath | Out-Host
    if ($LASTEXITCODE -ne 0) { Write-Warning "Release report was not updated." }
  } catch { Write-Warning $_.Exception.Message }
}

function Stop-ReleaseProgress {
  param(
    $Context,
    [int]$WaitForBrowserMs = 0
  )
  if ($null -eq $Context) { return }
  if ($WaitForBrowserMs -gt 0) {
    Start-Sleep -Milliseconds $WaitForBrowserMs
  }
  $process = $Context.Process
  if ($null -ne $process) {
    try {
      if (!$process.HasExited) {
        Stop-Process -Id $process.Id -Force -ErrorAction SilentlyContinue
        $null = $process.WaitForExit(3000)
      }
    } catch { }
  }
  Remove-Item -LiteralPath $Context.ReadyFile -Force -ErrorAction SilentlyContinue
}
