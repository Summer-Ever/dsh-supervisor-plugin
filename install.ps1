#Requires -Version 5.1
<#
.SYNOPSIS
  Tenon Supervisor Plugin（主管模式插件包）安装脚本，适用于 Windows + DeepSeek Harness。
.DESCRIPTION
  把 dsh-supervisor / dsh-supervisor-ui / dsh-supervisor-envelope 三个本地 bundle 插件
  复制到 DSH_HOME\plugins\tenon-supervisor，并把依赖与 bundles 写入指定 profile，
  最后在 profile 目录执行 pnpm install。
  任一步失败会自动还原 package.json 备份并报错退出。
.PARAMETER DshHome
  DSH 主目录，默认 %USERPROFILE%\.dsh（也可用环境变量 DSH_HOME 覆盖）。
.PARAMETER Profile
  profile 名称，默认 desktop。
.PARAMETER DryRun
  只打印将要执行的操作，不写任何文件、不执行 pnpm。
.PARAMETER SkipPnpmInstall
  跳过 pnpm install（仅用于离线检查或自动化测试；正式安装不要加）。
.EXAMPLE
  powershell -ExecutionPolicy Bypass -File .\install.ps1
.EXAMPLE
  powershell -ExecutionPolicy Bypass -File .\install.ps1 -DshHome 'D:\.dsh' -Profile desktop -DryRun
#>
[CmdletBinding()]
param(
  [string]$DshHome = $(if ($env:DSH_HOME) { $env:DSH_HOME } else { Join-Path $env:USERPROFILE '.dsh' }),
  [string]$Profile = 'desktop',
  [switch]$DryRun,
  [switch]$SkipPnpmInstall
)

$ErrorActionPreference = 'Stop'
$ScriptDir = if ($PSScriptRoot) { $PSScriptRoot } else { (Get-Location).Path }

# 依赖名 = package.json 里的包名；目录名用于复制；bundle 名用于 dsh.profile.bundles。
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
  # 必须写 UTF-8 无 BOM：Node 侧 JSON.parse 不接受 BOM 前缀。
  $text = $Object | ConvertTo-Json -Depth 100
  $utf8 = New-Object System.Text.UTF8Encoding($false)
  [System.IO.File]::WriteAllText($Path, $text + "`r`n", $utf8)
}

function New-BackupPath ([string]$FilePath) {
  $stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
  $candidate = "$FilePath.bak-tenon-$stamp"
  $i = 1
  while (Test-Path -LiteralPath $candidate) {
    $candidate = "$FilePath.bak-tenon-$stamp-$i"
    $i++
  }
  return $candidate
}

function Find-FirstFile ([string[]]$Candidates) {
  foreach ($c in $Candidates) {
    if ($c -and (Test-Path -LiteralPath $c -PathType Leaf)) { return $c }
  }
  return $null
}

function Find-NodeExe ([string]$RuntimeRoot) {
  $candidates = New-Object System.Collections.Generic.List[string]
  if ($RuntimeRoot) { $candidates.Add((Join-Path $RuntimeRoot 'dependencies\node\bin\node.exe')) }
  if ($env:DSH_NODE) { $candidates.Add($env:DSH_NODE) }
  $cmd = Get-Command node.exe -ErrorAction SilentlyContinue
  if ($cmd) { $candidates.Add($cmd.Source) }
  return (Find-FirstFile $candidates.ToArray())
}

function Get-RuntimeRoots {
  $roots = New-Object System.Collections.Generic.List[string]
  $runtimesRoot = Join-Path $DshHome 'dsh-runtimes'
  if (Test-Path -LiteralPath $runtimesRoot) {
    Get-ChildItem -LiteralPath $runtimesRoot -Directory -ErrorAction SilentlyContinue |
      Sort-Object LastWriteTime -Descending |
      ForEach-Object { $roots.Add($_.FullName) }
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
    $candidates = @($root, (Join-Path $root 'resources'))
    foreach ($c in $candidates) {
      if (-not (Test-Path -LiteralPath $c)) { continue }
      $runtimeDir = Join-Path $c 'runtime'
      if (Test-Path -LiteralPath $runtimeDir) {
        Get-ChildItem -LiteralPath $runtimeDir -Directory -ErrorAction SilentlyContinue |
          Sort-Object LastWriteTime -Descending |
          ForEach-Object { $roots.Add($_.FullName) }
      }
    }
  }
  return $roots.ToArray()
}

function Find-Pnpm {
  # 1) 显式覆盖：DSH_PNPM 可指向 pnpm.cjs 或 pnpm.cmd/exe
  if ($env:DSH_PNPM -and (Test-Path -LiteralPath $env:DSH_PNPM -PathType Leaf)) {
    $explicit = $env:DSH_PNPM
    if ($explicit -match '\.(cjs|js)$') {
      $node = Find-NodeExe $null
      if ($node) { return [pscustomobject]@{ Kind = 'node'; Node = $node; PnpmCjs = $explicit; Description = "$node $explicit（DSH_PNPM）" } }
    } else {
      return [pscustomobject]@{ Kind = 'exe'; Exe = $explicit; Description = "$explicit（DSH_PNPM）" }
    }
  }

  # 2) DSH 自带/安装目录里的 pnpm（node + pnpm.cjs）
  foreach ($runtimeRoot in (Get-RuntimeRoots)) {
    foreach ($rel in @('dependencies\pnpm\bin\pnpm.cjs', 'node_modules\pnpm\bin\pnpm.cjs')) {
      $cjs = Join-Path $runtimeRoot $rel
      if (Test-Path -LiteralPath $cjs -PathType Leaf) {
        $node = Find-NodeExe $runtimeRoot
        if ($node) { return [pscustomobject]@{ Kind = 'node'; Node = $node; PnpmCjs = $cjs; Description = "$node $cjs（DSH 自带运行时）" } }
      }
    }
  }

  # 3) PATH 上的 pnpm
  foreach ($name in @('pnpm.cmd', 'pnpm.exe', 'pnpm')) {
    $cmd = Get-Command $name -ErrorAction SilentlyContinue
    if ($cmd -and $cmd.Source) {
      return [pscustomobject]@{ Kind = 'exe'; Exe = $cmd.Source; Description = $cmd.Source }
    }
  }

  # 4) npx（会临时下载 pnpm，需要网络）
  foreach ($name in @('npx.cmd', 'npx.exe', 'npx')) {
    $cmd = Get-Command $name -ErrorAction SilentlyContinue
    if ($cmd -and $cmd.Source) {
      return [pscustomobject]@{ Kind = 'npx'; Npx = $cmd.Source; Description = "$($cmd.Source) --yes pnpm" }
    }
  }

  return $null
}

function Invoke-PnpmInstall ([string]$ProfileDir, $Pnpm) {
  if (-not $Pnpm) { throw '未找到可用的 pnpm。' }
  Write-Info "pnpm：$($Pnpm.Description)"
  Push-Location -LiteralPath $ProfileDir
  $code = $null
  try {
    if ($Pnpm.Kind -eq 'node') {
      Write-Info "执行：`"$($Pnpm.Node)`" `"$($Pnpm.PnpmCjs)`" install --reporter=append-only"
      & $Pnpm.Node $Pnpm.PnpmCjs install --reporter=append-only
    } elseif ($Pnpm.Kind -eq 'exe') {
      Write-Info "执行：`"$($Pnpm.Exe)`" install --reporter=append-only"
      & $Pnpm.Exe install --reporter=append-only
    } else {
      Write-Info "执行：`"$($Pnpm.Npx)`" --yes pnpm install --reporter=append-only"
      & $Pnpm.Npx --yes pnpm install --reporter=append-only
    }
    $code = $LASTEXITCODE
  } finally {
    Pop-Location
  }
  if ($null -eq $code) { $code = 0 }
  if ($code -ne 0) { throw "pnpm install 失败，退出码 $code。" }
}

function Add-OrSetProperty ($Object, [string]$Name, $Value) {
  $existing = $Object.PSObject.Properties[$Name]
  if ($existing) { $Object.$Name = $Value }
  else { $Object | Add-Member -MemberType NoteProperty -Name $Name -Value $Value -Force }
}

# ---------------------------------------------------------------- main
$exitCode = 0
$backupPath = $null
$pluginRoot = $null
$pluginRootExisted = $true
$jsonWritten = $false

try {
  Write-Host ''
  Write-Host 'Tenon Supervisor Plugin v0.1.3 安装程序' -ForegroundColor White
  if ($DryRun) { Write-Warn '预览模式（-DryRun）：不会写入任何文件，也不会执行 pnpm install。' }

  $DshHome = Get-AbsolutePath $DshHome
  $PluginRoot = Join-Path $DshHome 'plugins\tenon-supervisor'
  $pluginRoot = $PluginRoot

  Write-Step '1/6 检查 DSH 目录与 profile'
  if (-not (Test-Path -LiteralPath $DshHome -PathType Container)) {
    throw "DSH_HOME 不存在：$DshHome。请确认 DSH 已安装并至少启动过一次，或用 -DshHome 指定正确目录。"
  }
  $profilesDir = Join-Path $DshHome 'profiles'
  if (-not (Test-Path -LiteralPath $profilesDir -PathType Container)) {
    throw "未找到 profiles 目录：$profilesDir。DSH 版本过低或 DSH_HOME 指向错误。"
  }
  $profileDir = Join-Path $profilesDir $Profile
  if (-not (Test-Path -LiteralPath $profileDir -PathType Container)) {
    $available = @(Get-ChildItem -LiteralPath $profilesDir -Directory -ErrorAction SilentlyContinue | Select-Object -ExpandProperty Name)
    throw "profile 不存在：$profileDir。可用 profile：$($available -join ', ')。请用 -Profile <名称> 指定。"
  }
  $profileJson = Join-Path $profileDir 'package.json'
  if (-not (Test-Path -LiteralPath $profileJson -PathType Leaf)) {
    throw "profile 缺少 package.json：$profileJson。请先启动一次 DSH，让它初始化 profile。"
  }
  Write-Ok "DSH_HOME = $DshHome"
  Write-Ok "profile   = $profileDir"

  Write-Step '2/6 校验插件包完整性'
  foreach ($pkg in $Packages) {
    $srcDir = Join-Path $ScriptDir $pkg.Dir
    $srcJson = Join-Path $srcDir 'package.json'
    if (-not (Test-Path -LiteralPath $srcDir -PathType Container)) { throw "缺少插件目录：$srcDir（请先完整解压 zip，不要只复制 install.ps1）。" }
    if (-not (Test-Path -LiteralPath $srcJson -PathType Leaf)) { throw "插件目录缺少 package.json：$srcJson" }
    $meta = Read-JsonFile $srcJson
    if ($meta.name -ne $pkg.DependencyName) {
      throw "插件目录与包名不匹配：$srcJson 里 name=$($meta.name)，期望 $($pkg.DependencyName)。安装包可能被改动。"
    }
    Write-Ok "$($pkg.Dir)（$($meta.name) v$($meta.version)）"
  }

  Write-Step '3/6 读取 profile 配置'
  $profileObject = Read-JsonFile $profileJson
  $dependencies = $null
  if ($profileObject.PSObject.Properties['dependencies']) { $dependencies = $profileObject.dependencies }
  $dshNode = $null
  if ($profileObject.PSObject.Properties['dsh']) { $dshNode = $profileObject.dsh }
  $profileNode = $null
  if ($dshNode -and $dshNode.PSObject.Properties['profile']) { $profileNode = $dshNode.profile }
  $bundles = @()
  if ($profileNode -and $profileNode.PSObject.Properties['bundles']) { $bundles = @($profileNode.bundles) }
  Write-Ok "现有依赖 $((@($dependencies.PSObject.Properties).Count)) 项，现有 bundle $($bundles.Count) 个"

  $depValues = [ordered]@{}
  foreach ($pkg in $Packages) {
    $depValues[$pkg.DependencyName] = 'file:' + ((Join-Path $PluginRoot $pkg.Dir) -replace '\\', '/')
  }
  $missingBundles = @($Packages | Where-Object { $bundles -notcontains $_.BundleName } | ForEach-Object { $_.BundleName })

  Write-Step '4/6 生成变更计划'
  foreach ($name in $depValues.Keys) { Write-Info "dependencies[$name] = $($depValues[$name])" }
  if ($missingBundles.Count -eq 0) { Write-Info 'dsh.profile.bundles：三个 bundle 已存在，无需追加' }
  else { foreach ($b in $missingBundles) { Write-Info "dsh.profile.bundles += $b" } }

  $pnpm = Find-Pnpm
  if ($SkipPnpmInstall) {
    Write-Warn '已指定 -SkipPnpmInstall：跳过 pnpm install。'
  } elseif ($pnpm) {
    Write-Info "pnpm install 将使用：$($pnpm.Description)"
  } else {
    Write-Warn '未找到 pnpm（DSH 自带运行时 / PATH / npx 均不可用）；正式安装会在该步失败并回滚，需先安装 Node 22+ 与 pnpm。'
  }

  if ($DryRun) {
    Write-Step '预览完成'
    Write-Info "将备份：$profileJson.bak-tenon-<时间戳>"
    Write-Info "将复制插件到：$PluginRoot"
    Write-Host ''
    Write-Host '[DRY-RUN] 未写入任何文件。去掉 -DryRun 即执行正式安装。' -ForegroundColor Yellow
    exit 0
  }

  Write-Step '5/6 备份并写入配置'
  $backupPath = New-BackupPath $profileJson
  Copy-Item -LiteralPath $profileJson -Destination $backupPath -Force
  Write-Ok "已备份：$backupPath"

  # 复制插件（先清理同名旧目录，保证升级不留旧文件）
  $pluginRootExisted = Test-Path -LiteralPath $PluginRoot -PathType Container
  if (-not $pluginRootExisted) { New-Item -ItemType Directory -Path $PluginRoot -Force | Out-Null }
  foreach ($pkg in $Packages) {
    $srcDir = Join-Path $ScriptDir $pkg.Dir
    $destDir = Join-Path $PluginRoot $pkg.Dir
    if (-not (Test-PathInside $destDir $PluginRoot) -or ([System.IO.Path]::GetFullPath($destDir) -eq [System.IO.Path]::GetFullPath($PluginRoot))) {
      throw "拒绝写入可疑目标路径：$destDir"
    }
    if (Test-Path -LiteralPath $destDir) { Remove-Item -LiteralPath $destDir -Recurse -Force }
    Copy-Item -LiteralPath $srcDir -Destination $destDir -Recurse -Force
    Write-Ok "已复制 $($pkg.Dir) -> $destDir"
  }

  # 写 dependencies
  if (-not $profileObject.PSObject.Properties['dependencies']) {
    Add-OrSetProperty $profileObject 'dependencies' ([pscustomobject]@{})
  }
  foreach ($name in $depValues.Keys) {
    Add-OrSetProperty $profileObject.dependencies $name $depValues[$name]
  }

  # 写 dsh.profile.bundles
  if (-not $profileObject.PSObject.Properties['dsh']) { Add-OrSetProperty $profileObject 'dsh' ([pscustomobject]@{}) }
  if (-not $profileObject.dsh.PSObject.Properties['profile']) { Add-OrSetProperty $profileObject.dsh 'profile' ([pscustomobject]@{}) }
  if (-not $profileObject.dsh.profile.PSObject.Properties['bundles']) {
    Add-OrSetProperty $profileObject.dsh.profile 'bundles' @()
  }
  $newBundles = @($profileObject.dsh.profile.bundles)
  foreach ($b in $missingBundles) { if ($newBundles -notcontains $b) { $newBundles += $b } }
  $profileObject.dsh.profile.bundles = [object[]]$newBundles

  Write-JsonFile $profileJson $profileObject
  $jsonWritten = $true
  Write-Ok "已写入：$profileJson"

  Write-Step '6/6 安装依赖（pnpm install）'
  if ($SkipPnpmInstall) {
    Write-Warn '已跳过 pnpm install；插件文件与配置已就位，但 node_modules 尚未创建。'
  } else {
    if (-not $pnpm) {
      throw '未找到 pnpm。请安装 Node 22+（含 npm/npx）后重试，或设置 DSH_PNPM 指向 pnpm.cjs，或在 profile 目录手动执行 pnpm install。'
    }
    Invoke-PnpmInstall $profileDir $pnpm
    Write-Ok 'pnpm install 完成'
    foreach ($pkg in $Packages) {
      $linked = Join-Path $profileDir ("node_modules\" + ($pkg.DependencyName -replace '/', '\'))
      if (Test-Path -LiteralPath $linked) { Write-Ok "已链接 $($pkg.DependencyName)" }
      else { Write-Warn "node_modules 中未看到 $($pkg.DependencyName)，请检查 pnpm 输出。" }
    }
  }

  Write-Host ''
  Write-Host '====================================================' -ForegroundColor Green
  Write-Host ' 安装完成！' -ForegroundColor Green
  Write-Host '====================================================' -ForegroundColor Green
  Write-Host "  插件目录：$PluginRoot"
  Write-Host "  profile ：$profileDir"
  Write-Host "  备份    ：$backupPath"
  Write-Host ''
  Write-Host '  请完全退出并重启 DSH 后生效。' -ForegroundColor Yellow
  Write-Host '  重启后新建会话，应出现 supervisor_* 工具（supervisor_status / supervisor_dispatch /' -ForegroundColor Yellow
  Write-Host '  supervisor_report 等）以及主管回执信封 UI。' -ForegroundColor Yellow
  Write-Host ''
}
catch {
  Write-Fail $_.Exception.Message
  if ($backupPath -and (Test-Path -LiteralPath $backupPath)) {
    try {
      if ($jsonWritten) {
        Copy-Item -LiteralPath $backupPath -Destination $profileJson -Force
        Write-Warn "已还原 profile 配置：$profileJson"
      } else {
        Write-Warn "配置尚未写入，无需还原；备份仍保留在：$backupPath"
      }
    } catch {
      Write-Fail "还原备份失败：$($_.Exception.Message)。请手动把 $backupPath 复制回 $profileJson"
    }
  }
  if ($pluginRoot -and (-not $pluginRootExisted) -and (Test-Path -LiteralPath $pluginRoot)) {
    try {
      if (Test-PathInside $pluginRoot (Join-Path $DshHome 'plugins')) {
        Remove-Item -LiteralPath $pluginRoot -Recurse -Force
        Write-Warn "已清理本次新建的插件目录：$pluginRoot"
      }
    } catch {
      Write-Warn "清理插件目录失败：$($_.Exception.Message)"
    }
  }
  Write-Host ''
  Write-Host '安装未完成。修复上面的问题后可重新运行本脚本（脚本是幂等的）。' -ForegroundColor Red
  $exitCode = 1
}

exit $exitCode
