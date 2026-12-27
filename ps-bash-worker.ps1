param(
  [Parameter(Mandatory = $true)][string]$ModulePath,
  [Parameter(Mandatory = $true)][string]$Token,
  [int]$MaxOutputChars = 16000
)
# Long-lived, per-agent Bash RPC worker for the Zen ps-bash adapter.
# The PsBash module is imported only into this worker: its AllScope aliases
# can never touch the PowerShell terminal the model uses for Windows work.
$ErrorActionPreference = 'Continue'
$ProgressPreference = 'SilentlyContinue'
$script:FramePrefix = '@@DSH_PSBASH_' + $Token + '@@'
$script:MaxOutputChars = $MaxOutputChars

function Send-PsBashFrame {
  param([System.Collections.IDictionary]$Frame)
  try {
    $json = $Frame | ConvertTo-Json -Depth 8 -Compress
    $bytes = [System.Text.Encoding]::UTF8.GetBytes($json)
    [Console]::Out.WriteLine($script:FramePrefix + [Convert]::ToBase64String($bytes))
    [Console]::Out.Flush()
  } catch {
    # Do not throw back into the RPC loop; a broken pipe means the parent quit.
  }
}

try {
  [Console]::InputEncoding = [System.Text.UTF8Encoding]::new($false)
  [Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
  $OutputEncoding = [System.Text.UTF8Encoding]::new($false)
  Import-Module -Name $ModulePath -DisableNameChecking -ErrorAction Stop
} catch {
  Send-PsBashFrame ([ordered]@{ type = 'fatal'; message = ('ps-bash worker could not import PsBash: ' + $_.Exception.Message); detail = $_.ScriptStackTrace })
  exit 1
}

Send-PsBashFrame ([ordered]@{ type = 'ready'; pid = $PID; pwsh = $PSVersionTable.PSVersion.ToString(); outputEncoding = [Console]::OutputEncoding.WebName })

while ($true) {
  $line = $null
  try { $line = [Console]::In.ReadLine() } catch { break }
  if ($null -eq $line) { break }
  if ($line.Trim().Length -eq 0) { continue }

  $req = $null
  try {
    $json = [System.Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($line))
    $req = $json | ConvertFrom-Json
  } catch {
    Send-PsBashFrame ([ordered]@{ type = 'response'; id = ''; ok = $false; failure = ('bad request: ' + $_.Exception.Message) })
    continue
  }
  if ($req.action -eq 'shutdown') {
    Send-PsBashFrame ([ordered]@{ type = 'bye'; id = [string]$req.id })
    break
  }
  if ($req.action -ne 'run') { continue }

  $id = [string]$req.id
  $command = [string]$req.command
  $cwd = [string]$req.cwd
  $started = [System.Diagnostics.Stopwatch]::StartNew()
  $fatal = $null
  $raw = @()
  $exitCode = $null
  try {
    if ($cwd.Length -gt 0) {
      [Environment]::CurrentDirectory = $cwd
      Set-Location -LiteralPath $cwd -ErrorAction Stop
    }
    $global:LASTEXITCODE = $null
    $raw = @(& bash -c $command 2>&1)
    $exitCode = $global:LASTEXITCODE
    if ($null -eq $exitCode) { $exitCode = if ($?) { 0 } else { 1 } }
  } catch {
    $fatal = $_.Exception.Message
    $raw = @($_)
    $exitCode = 1
  }

  $out = [System.Text.StringBuilder]::new()
  $err = [System.Text.StringBuilder]::new()
  $combined = [System.Text.StringBuilder]::new()
  foreach ($item in $raw) {
    if ($null -eq $item) { continue }
    $text = $null
    if ($item -is [System.Management.Automation.ErrorRecord]) {
      $text = [string]$item.Exception.Message
      if (-not $text.EndsWith("`n")) { $text += "`n" }
      [void]$err.Append($text)
    } elseif ($item -is [string]) {
      $text = $item + "`n"
      [void]$out.Append($text)
    } elseif ($null -ne $item.PSObject.Properties['BashText']) {
      $text = [string]$item.BashText
      $noNewline = ($null -ne $item.PSObject.Properties['NoTrailingNewline']) -and [bool]$item.NoTrailingNewline
      if (-not $noNewline -and -not $text.EndsWith("`n")) { $text += "`n" }
      [void]$out.Append($text)
    } else {
      $text = (($item | Out-String -Width 4096) -replace "`r`n", "`n")
      [void]$out.Append($text)
    }
    [void]$combined.Append($text)
  }
  $started.Stop()
  $fullOutput = $combined.ToString().TrimEnd("`r", "`n")
  $truncated = $false
  if ($fullOutput.Length -gt $script:MaxOutputChars) {
    $cut = $script:MaxOutputChars
    if ($cut -gt 0 -and [char]::IsHighSurrogate($fullOutput[$cut - 1])) { $cut -= 1 }
    $fullOutput = $fullOutput.Substring(0, $cut)
    $truncated = $true
  }
  Send-PsBashFrame ([ordered]@{
    type = 'response'
    id = $id
    ok = ($null -eq $fatal)
    output = $fullOutput
    stdout = $out.ToString().TrimEnd("`r", "`n")
    stderr = $err.ToString().TrimEnd("`r", "`n")
    exitCode = [int]$exitCode
    truncated = $truncated
    elapsedMs = [double]$started.Elapsed.TotalMilliseconds
    fatal = $fatal
  })
}
