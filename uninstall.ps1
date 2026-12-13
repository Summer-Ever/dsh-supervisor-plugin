#Requires -Version 5.1
<#
.SYNOPSIS
  Tenon Supervisor Plugin 卸载脚本（Windows + DeepSeek Harness）。
.DESCRIPTION
  从指定 profile 的 dependencies 与 dsh.profile.bundles 中移除三个主管模式插件，
  然后在 profile 目录执行 pnpm install。默认保留插件文件并提示手动删除。
.PARAMETER DshHome
  DSH 主目录，默认 %USERPROFILE%\.dsh（也可用环境变量 DSH_HOME 覆盖）。
.PARAMETER Profile
  profile 名称，默认 desktop。
.PARAMETER DryRun
  只打印将要执行的操作，不写任何文件、不执行 pnpm。
.PARAMETER SkipPnpmInstall
  跳过 pnpm install（仅用于离线检查或自动化测试）。
.PARAMETER RemovePluginFiles
  卸载成功后同时删除 DSH_HOME\plugins\tenon-supervisor 目录。
.EXAMPLE
  powershell -ExecutionPolicy Bypass -File .\uninstall.ps1
#>
[CmdletBinding()]
param(
  [string]$DshHome = $(if ($env:DSH_HOME) { $env:DSH_HOME } else { Join-Path $env:USERPROFILE '.dsh' }),
  [string]$Profile = 'desktop',
  [switch]$DryRun,
  [switch]$SkipPnpmInstall,
  [switch]$RemovePluginFiles
)

$ErrorActionPreference = 'Stop'
$ScriptDir = if ($PSScriptRoot) { $PSScriptRoot } else { (Get-Location).Path }

$Packages = @(
  [pscustomobject]@{ Dir = 'dsh-supervisor';          DependencyName = '@local/dsh-supervisor'; BundleName = '@local/dsh-supervisor' },
  [pscustomobject]@{ Dir = 'dsh-supervisor-ui';       DependencyName = 'dsh-supervisor-ui';      BundleName = 'dsh-supervisor-ui' },
  [pscustomobject]@{ Dir = 'dsh-supervisor-envelope'; DependencyName = 'dsh-supervisor-envelope'; BundleName = 'dsh-supervisor-envelope' }
)

function Write-Step ([string]$Message) { Write-Host ''; Write-Host "==> $Message" -ForegroundColor Cyan }
function Write-Info ([string]$Message) { Write-Host "    $Message" }
function Write-Ok   ([string]$Message) { Write-Host "[ OK ] $Message" -ForegroundColor Green }
function Write-Warn ([string]$Message) { Write-Host "[WARN] $Message" -ForegroundColor Yellow }
function Write-Fail ([string]$Message) { Write-Host "[FAIL] $Message" -ForegroundColor Red }

function Get-AbsolutePath ([string]$Path) {
  if ([string]::IsNullOrWhiteSpace($Path)) { throw '路径不能为空。' }
  $p = $Path.Trim().Trim('"')
  if ($p -eq '~') { $p = $env:USERPROFILE }
  elseif ($p.StartsWith('~\') -or $p.StartsWith('~/')) { $p = Join-Path $env:USERPROFILE $p.Substring(2) }
  return [System.IO.Path]::GetFullPath($p)
}

function Test-PathInside ([string]$Child, [string]$Root) {
  $c = [System.IO.Path]::GetFullPath($Child).TrimEnd('\', '/') + [System.IO.Path]::DirectorySeparatorChar
  $r = [System.IO.Path]::GetFullPath($Root).TrimEnd('\', '/') + [System.IO.Path]::DirectorySeparatorChar
  return $c.StartsWith($r, [System.StringComparison]::OrdinalIgnoreCase)
}

function Read-JsonFile ([string]$Path) {
  $text = Get-Content -LiteralPath $Path -Raw -Encoding UTF8
  if ([string]::IsNullOrWhiteSpace($text)) { throw "JSON 文件为空：$Path" }
  return ($text | ConvertFrom-Json)
}

function Write-JsonFile ([string]$Path, $Object) {
  $text = $Object | ConvertTo-Json -Depth 100
  $utf8 = New-Object System.Text.UTF8Encoding($false)
  [System.IO.File]::WriteAllText($Path, $text + "`r`n", $utf8)
}

function New-BackupPath ([string]$FilePath) {
  $stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
  $candidate = "$FilePath.bak-tenon-uninstall-$stamp"
  $i = 1
  while (Test-Path -LiteralPath $candidate) {
    $candidate = "$FilePath.bak-tenon-uninstall-$stamp-$i"
    $i++
  }
  return $candidate
}

function Find-FirstFile ([string[]]$Candidates) {
  foreach ($c in $Candidates) { if ($c -and (Test-Path -LiteralPath $c -PathType Leaf)) { return $c } }
  return $null
}

function Find-NodeExe ([string]$RuntimeRoot) {
  $candidates = New-Object System.Collections.Generic.List[string]
  if ($RuntimeRoot) { $candidates.Add((Join-Path $RuntimeRoot 'dependencies\node\bin\node.exe')) }
  if ($env:DSH_NODE) { $candidates.Add($env:DSH_NODE) }
  $cmd = Get-Command node.exe -ErrorAction SilentlyContinue
  if ($cmd) { $candidates.Add($cmd.Path) }
  return (Find-FirstFile $candidates.ToArray())
}

function Get-RuntimeRoots {
  $roots = New-Object System.Collections.Generic.List[string]
  $runtimesRoot = Join-Path $DshHome 'dsh-runtimes'
  if (Test-Path -LiteralPath $runtimesRoot) {
    Get-ChildItem -LiteralPath $runtimesRoot -Directory -ErrorAction SilentlyContinue |
      Sort-Object LastWriteTime -Descending | ForEach-Object { $roots.Add($_.FullName) }
  }
  $installRoots = New-Object System.Collections.Generic.List[string]
  if ($env:DSH_INSTALL_ROOT) { $installRoots.Add($env:DSH_INSTALL_ROOT) }
  if ($env:DSH_RESOURCES) { $installRoots.Add($env:DSH_RESOURCES) }
  foreach ($r in @('D:\dsh\resources', 'E:\dsh\resources',
                   (Join-Path $env:LOCALAPPDATA 'Programs\DSH\resources'),
                   (Join-Path $env:LOCALAPPDATA 'Programs\dsh\resources'),
                   (Join-Path $env:ProgramFiles 'DSH\resources'),
                   (Join-Path ${env:ProgramFiles(x86)} 'DSH\resources'))) {
    if ($r) { $installRoots.Add($r) }
  }
  foreach ($root in $installRoots) {
    if (-not $root) { continue }
    foreach ($c in @($root, (Join-Path $root 'resources'))) {
      if (-not (Test-Path -LiteralPath $c)) { continue }
      $runtimeDir = Join-Path $c 'runtime'
      if (Test-Path -LiteralPath $runtimeDir) {
        Get-ChildItem -LiteralPath $runtimeDir -Directory -ErrorAction SilentlyContinue |
          Sort-Object LastWriteTime -Descending | ForEach-Object { $roots.Add($_.FullName) }
      }
    }
  }
  return $roots.ToArray()
}

function Find-Pnpm {
  if ($env:DSH_PNPM -and (Test-Path -LiteralPath $env:DSH_PNPM -PathType Leaf)) {
    $explicit = $env:DSH_PNPM
    if ($explicit -match '\.(cjs|js)$') {
      $node = Find-NodeExe $null
      if ($node) { return [pscustomobject]@{ Kind = 'node'; Node = $node; PnpmCjs = $explicit; Description = "$node $explicit（DSH_PNPM）" } }
    } else {
      return [pscustomobject]@{ Kind = 'exe'; Exe = $explicit; Description = "$explicit（DSH_PNPM）" }
    }
  }
  foreach ($runtimeRoot in (Get-RuntimeRoots)) {
    foreach ($rel in @('dependencies\pnpm\bin\pnpm.cjs', 'node_modules\pnpm\bin\pnpm.cjs')) {
      $cjs = Join-Path $runtimeRoot $rel
      if (Test-Path -LiteralPath $cjs -PathType Leaf) {
        $node = Find-NodeExe $runtimeRoot
        if ($node) { return [pscustomobject]@{ Kind = 'node'; Node = $node; PnpmCjs = $cjs; Description = "$node $cjs（DSH 自带运行时）" } }
      }
    }
  }
  foreach ($name in @('pnpm.cmd', 'pnpm.exe', 'pnpm')) {
    $cmd = Get-Command $name -ErrorAction SilentlyContinue
    if ($cmd -and $cmd.Path) { return [pscustomobject]@{ Kind = 'exe'; Exe = $cmd.Path; Description = $cmd.Path } }
  }
  foreach ($name in @('npx.cmd', 'npx.exe', 'npx')) {
    $cmd = Get-Command $name -ErrorAction SilentlyContinue
    if ($cmd -and $cmd.Path) { return [pscustomobject]@{ Kind = 'npx'; Npx = $cmd.Path; Description = "$($cmd.Path) --yes pnpm" } }
  }
  return $null
}

function Invoke-PnpmInstall ([string]$ProfileDir, $Pnpm) {
  if (-not $Pnpm) { throw '未找到可用的 pnpm。' }
  Write-Info "pnpm：$($Pnpm.Description)"
  Push-Location -LiteralPath $ProfileDir
  $code = $null
  try {
    if ($Pnpm.Kind -eq 'node') { & $Pnpm.Node $Pnpm.PnpmCjs install --reporter=append-only }
    elseif ($Pnpm.Kind -eq 'exe') { & $Pnpm.Exe install --reporter=append-only }
    else { & $Pnpm.Npx --yes pnpm install --reporter=append-only }
    $code = $LASTEXITCODE
  } finally {
    Pop-Location
  }
  if ($null -eq $code) { $code = 0 }
  if ($code -ne 0) { throw "pnpm install 失败，退出码 $code。" }
}

# ---------------------------------------------------------------- main
$exitCode = 0
$backupPath = $null
$jsonWritten = $false
$pluginRoot = $null

try {
  Write-Host ''
  Write-Host 'Tenon Supervisor Plugin v0.1.3 卸载程序' -ForegroundColor White
  if ($DryRun) { Write-Warn '预览模式（-DryRun）：不会写入任何文件，也不会执行 pnpm install。' }

  $DshHome = Get-AbsolutePath $DshHome
  Write-Step '1/5 检查 DSH 目录与 profile'
  $profilesDir = Join-Path $DshHome 'profiles'
  if (-not (Test-Path -LiteralPath $profilesDir -PathType Container)) { throw "未找到 profiles 目录：$profilesDir。请用 -DshHome 指定正确的 DSH 目录。" }
  $profileDir = Join-Path $profilesDir $Profile
  if (-not (Test-Path -LiteralPath $profileDir -PathType Container)) {
    $available = @(Get-ChildItem -LiteralPath $profilesDir -Directory -ErrorAction SilentlyContinue | Select-Object -ExpandProperty Name)
    throw "profile 不存在：$profileDir。可用 profile：$($available -join ', ')。"
  }
  $profileJson = Join-Path $profileDir 'package.json'
  if (-not (Test-Path -LiteralPath $profileJson -PathType Leaf)) { throw "profile 缺少 package.json：$profileJson" }
  Write-Ok "profile = $profileDir"

  Write-Step '2/5 读取 profile 配置'
  $profileObject = Read-JsonFile $profileJson
  $dependencies = $null
  if ($profileObject.PSObject.Properties['dependencies']) { $dependencies = $profileObject.dependencies }
  $profileNode = $null
  if ($profileObject.PSObject.Properties['dsh'] -and $profileObject.dsh.PSObject.Properties['profile']) { $profileNode = $profileObject.dsh.profile }
  $bundles = @()
  if ($profileNode -and $profileNode.PSObject.Properties['bundles']) { $bundles = @($profileNode.bundles) }

  $depsToRemove = @()
  foreach ($pkg in $Packages) {
    if ($dependencies -and $dependencies.PSObject.Properties[$pkg.DependencyName]) { $depsToRemove += $pkg.DependencyName }
  }
  $bundlesToRemove = @()
  foreach ($pkg in $Packages) {
    if ($bundles -contains $pkg.BundleName) { $bundlesToRemove += $pkg.BundleName }
  }

  Write-Step '3/5 生成变更计划'
  if ($depsToRemove.Count -eq 0) { Write-Info 'dependencies：三项均不存在，无需移除' }
  else { foreach ($d in $depsToRemove) { Write-Info "dependencies 移除 $d" } }
  if ($bundlesToRemove.Count -eq 0) { Write-Info 'dsh.profile.bundles：三项均不存在，无需移除' }
  else { foreach ($b in $bundlesToRemove) { Write-Info "dsh.profile.bundles 移除 $b" } }
  $pluginRoot = Join-Path $DshHome 'plugins\tenon-supervisor'
  if (Test-Path -LiteralPath $pluginRoot) { Write-Info "插件文件目录：$pluginRoot（默认保留，需手动删除）" }

  $changed = ($depsToRemove.Count -gt 0) -or ($bundlesToRemove.Count -gt 0)
  $pnpm = Find-Pnpm
  if ($SkipPnpmInstall) { Write-Warn '已指定 -SkipPnpmInstall：跳过 pnpm install。' }
  elseif ($pnpm) { Write-Info "pnpm install 将使用：$($pnpm.Description)" }
  else { Write-Warn '未找到 pnpm；正式卸载会在该步失败并回滚。' }

  if ($DryRun) {
    Write-Host ''
    Write-Host '[DRY-RUN] 未写入任何文件。' -ForegroundColor Yellow
    exit 0
  }

  if (-not $changed) {
    Write-Step '4/5 无需修改配置'
    Write-Ok 'dependencies 与 bundles 中都没有这三个插件，配置保持原样。'
  } else {
    Write-Step '4/5 备份并写入配置'
    $backupPath = New-BackupPath $profileJson
    Copy-Item -LiteralPath $profileJson -Destination $backupPath -Force
    Write-Ok "已备份：$backupPath"

    foreach ($name in $depsToRemove) { $profileObject.dependencies.PSObject.Properties.Remove($name) }
    if ($profileNode -and $profileNode.PSObject.Properties['bundles']) {
      $newBundles = @($bundles | Where-Object { $bundlesToRemove -notcontains $_ })
      $profileNode.bundles = [object[]]$newBundles
    }
    Write-JsonFile $profileJson $profileObject
    $jsonWritten = $true
    Write-Ok "已写入：$profileJson"
  }

  Write-Step '5/5 更新依赖（pnpm install）'
  if ($SkipPnpmInstall) {
    Write-Warn '已跳过 pnpm install；下次启动 DSH 时可能仍需手动在 profile 目录执行 pnpm install。'
  } elseif (-not $changed) {
    Write-Info '配置未变化，跳过 pnpm install。'
  } else {
    if (-not $pnpm) { throw '未找到 pnpm。请在 profile 目录手动执行 pnpm install，或先安装 Node 22+/pnpm。' }
    Invoke-PnpmInstall $profileDir $pnpm
    Write-Ok 'pnpm install 完成'
  }

  if ($RemovePluginFiles) {
    if (Test-Path -LiteralPath $pluginRoot) {
      $pluginsDir = Join-Path $DshHome 'plugins'
      if ((Test-PathInside $pluginRoot $pluginsDir) -and ([System.IO.Path]::GetFullPath($pluginRoot) -ne [System.IO.Path]::GetFullPath($pluginsDir))) {
        Remove-Item -LiteralPath $pluginRoot -Recurse -Force
        Write-Ok "已删除插件目录：$pluginRoot"
      } else {
        Write-Warn "拒绝删除可疑路径：$pluginRoot"
      }
    }
  }

  Write-Host ''
  Write-Host '====================================================' -ForegroundColor Green
  Write-Host ' 卸载完成' -ForegroundColor Green
  Write-Host '====================================================' -ForegroundColor Green
  Write-Host "  profile：$profileDir"
  if ($backupPath) { Write-Host "  备份   ：$backupPath" }
  if (-not $RemovePluginFiles -and (Test-Path -LiteralPath $pluginRoot)) {
    Write-Host ''
    Write-Host '  插件文件仍在：' -ForegroundColor Yellow
    Write-Host "  $pluginRoot" -ForegroundColor Yellow
    Write-Host '  确认不再使用后可手动删除该目录，或卸载时加 -RemovePluginFiles。' -ForegroundColor Yellow
  }
  Write-Host ''
  Write-Host '  请完全退出并重启 DSH 后生效。' -ForegroundColor Yellow
  Write-Host ''
}
catch {
  Write-Fail $_.Exception.Message
  if ($backupPath -and $jsonWritten -and (Test-Path -LiteralPath $backupPath)) {
    try {
      Copy-Item -LiteralPath $backupPath -Destination $profileJson -Force
      Write-Warn "已还原 profile 配置：$profileJson"
    } catch {
      Write-Fail "还原备份失败：$($_.Exception.Message)。请手动把 $backupPath 复制回 $profileJson"
    }
  }
  Write-Host ''
  Write-Host '卸载未完成。修复上面的问题后可重新运行本脚本（脚本是幂等的）。' -ForegroundColor Red
  $exitCode = 1
}

exit $exitCode
