/**
 * 资源采集器 PowerShell 脚本（Windows PowerShell 5.1 兼容）。
 * 协议：主进程通过 stdin 发送 "sample"（或 "exit"），每次采样向 stdout 写一行 JSON。
 * stdin 关闭（主进程退出/崩溃）时 ReadLine 返回 null，采集器自行退出，避免孤儿进程。
 * 脚本不包含任何用户路径插值；项目路径匹配在主进程中完成。
 */
export const RESOURCE_COLLECTOR_SCRIPT = String.raw`
$ErrorActionPreference = 'SilentlyContinue'
$WarningPreference = 'SilentlyContinue'
$ProgressPreference = 'SilentlyContinue'
$InformationPreference = 'SilentlyContinue'
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
[Console]::InputEncoding = New-Object System.Text.UTF8Encoding($false)

$logical = [Environment]::ProcessorCount
if ($logical -lt 1) { $logical = 1 }

$cimCache = @{}
$lastCimRefresh = [DateTime]::MinValue
$lastOsRefresh = [DateTime]::MinValue
$memTotal = $null
$memFree = $null
$memSampledAt = $null
$volumes = @()
$volumesSampledAt = $null
$sampleCount = 0

function To-EpochMs($value) {
  if ($null -eq $value) { return $null }
  try {
    if ($value -is [datetime]) {
      return [int64]([DateTimeOffset]$value).ToUnixTimeMilliseconds()
    }
    return [int64]([DateTimeOffset]::Parse([string]$value)).ToUnixTimeMilliseconds()
  } catch {
    return $null
  }
}

function Update-CimCache {
  $next = @{}
  $rows = @(Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId,Name,CommandLine,CreationDate -ErrorAction SilentlyContinue)
  foreach ($row in $rows) {
    $procId = [int]$row.ProcessId
    $parent = $null
    if ($null -ne $row.ParentProcessId) { $parent = [int]$row.ParentProcessId }
    $created = To-EpochMs $row.CreationDate
    $name = ''
    if ($null -ne $row.Name) { $name = [string]$row.Name }
    $cmd = ''
    if ($null -ne $row.CommandLine) { $cmd = [string]$row.CommandLine }
    $next[$procId] = [pscustomobject]@{
      ppid = $parent
      name = $name
      cmd = $cmd
      created = $created
    }
  }
  $script:cimCache = $next
  $script:lastCimRefresh = [DateTime]::UtcNow
  return $next
}

while ($true) {
  $line = [Console]::In.ReadLine()
  if ($null -eq $line) { break }
  $line = $line.Trim()
  if ($line -eq '') { continue }
  if ($line -eq 'exit') { break }
  $sampleCount = $sampleCount + 1

  $now = [DateTime]::UtcNow
  $nowMs = [int64]([DateTimeOffset]$now).ToUnixTimeMilliseconds()

  $baseRows = @()
  $missingMeta = $false
  $cpuStartMs = [int64]([DateTimeOffset]::UtcNow).ToUnixTimeMilliseconds()
  $gp = @(Get-Process -ErrorAction SilentlyContinue)
  foreach ($p in $gp) {
    $procId = [int]$p.Id
    $startMs = $null
    try {
      if ($null -ne $p.StartTime) {
        $startMs = [int64]([DateTimeOffset]$p.StartTime).ToUnixTimeMilliseconds()
      }
    } catch { $startMs = $null }
    $cpuMs = $null
    try { $cpuMs = [double]$p.TotalProcessorTime.TotalMilliseconds } catch { $cpuMs = $null }
    $ws = $null
    try { $ws = [double]$p.WorkingSet64 } catch { $ws = $null }
    $priv = $null
    try { $priv = [double]$p.PrivateMemorySize64 } catch { $priv = $null }
    $procName = ''
    try { $procName = [string]$p.ProcessName } catch { $procName = '' }
    $baseRows += [pscustomobject]@{
      pid = $procId
      name = $procName
      created = $startMs
      cpuMs = $cpuMs
      ws = $ws
      priv = $priv
    }
    if (-not $cimCache.ContainsKey($procId)) {
      $missingMeta = $true
    } else {
      $cached = $cimCache[$procId]
      if ($null -ne $startMs -and $null -ne $cached.created) {
        if ([Math]::Abs([double]$cached.created - [double]$startMs) -gt 2000) {
          $missingMeta = $true
        }
      }
    }
  }
  $cpuEndMs = [int64]([DateTimeOffset]::UtcNow).ToUnixTimeMilliseconds()
  $cpuAtMs = [int64][Math]::Round((([double]$cpuStartMs + [double]$cpuEndMs) / 2.0))
  if ($cpuAtMs -lt 1) { $cpuAtMs = $cpuEndMs }
  if ($cpuAtMs -lt 1) { $cpuAtMs = $nowMs }

  if ($missingMeta -or (($now - $lastCimRefresh).TotalMilliseconds -ge 60000)) {
    [void](Update-CimCache)
  }

  if (($null -eq $memTotal) -or (($now - $lastOsRefresh).TotalMilliseconds -ge 10000)) {
    $lastOsRefresh = $now
    try {
      $os = Get-CimInstance Win32_OperatingSystem -ErrorAction Stop
      $memTotal = [double]$os.TotalVisibleMemorySize * 1024
      $memFree = [double]$os.FreePhysicalMemory * 1024
      $memSampledAt = [int64]([DateTimeOffset]::UtcNow).ToUnixTimeMilliseconds()
    } catch { }
    try {
      $drives = @(Get-CimInstance Win32_LogicalDisk -Filter "DriveType=3" -ErrorAction Stop)
      $nextVolumes = @()
      foreach ($drive in $drives) {
        if ($null -eq $drive.Size) { continue }
        $driveId = [string]$drive.DeviceID
        $nextVolumes += [pscustomobject]@{
          id = $driveId
          t = [double]$drive.Size
          f = [double]$drive.FreeSpace
        }
      }
      $volumes = $nextVolumes
      $volumesSampledAt = [int64]([DateTimeOffset]::UtcNow).ToUnixTimeMilliseconds()
    } catch { }
  }

  $outProcs = @()
  foreach ($row in $baseRows) {
    $meta = $null
    if ($cimCache.ContainsKey($row.pid)) { $meta = $cimCache[$row.pid] }
    $ppid = $null
    $outName = 'PID ' + $row.pid
    $cmd = $null
    $created = $row.created
    if ($null -ne $meta) {
      if ($null -ne $meta.ppid) { $ppid = $meta.ppid }
      if ($meta.name) { $outName = $meta.name }
      if ($meta.cmd) { $cmd = $meta.cmd }
      if ($null -eq $created -and $null -ne $meta.created) { $created = $meta.created }
    } elseif ($row.name) {
      $outName = $row.name + '.exe'
    }
    $outProcs += [pscustomobject]@{
      pid = $row.pid
      ppid = $ppid
      name = $outName
      created = $created
      cpuMs = $row.cpuMs
      ws = $row.ws
      priv = $row.priv
      cmd = $cmd
    }
  }

  $payload = [pscustomobject]@{
    v = 1
    t = $nowMs
    cpuAtMs = $cpuAtMs
    lp = $logical
    sys = [pscustomobject]@{
      mt = $memTotal
      mf = $memFree
      ms = $memSampledAt
      vs = $volumesSampledAt
      vols = @($volumes)
    }
    procs = @($outProcs)
  }
  $json = ConvertTo-Json -InputObject $payload -Compress -Depth 5
  [Console]::Out.WriteLine($json)
  [Console]::Out.Flush()
  $payload = $null
  $json = $null
  $outProcs = $null
  $baseRows = $null
  if (($sampleCount % 5) -eq 0) { [GC]::Collect() }
}
`
