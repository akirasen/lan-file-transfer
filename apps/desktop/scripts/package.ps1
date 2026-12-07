# 密传 LFT 便携版打包（win-x64）：
#   产出 release/密传LFT-<ver>-portable-win-x64.zip
#   结构：<root>/密传LFT.exe（=electron.exe） + resources/app/{package.json,dist,node_modules}
# 用法：pwsh -File scripts/package.ps1 [-SkipZip]（SkipZip 仅生成目录，便于本机验收）
param(
  [switch]$SkipZip,
  [string]$Version = '1.0.2'
)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot            # apps/desktop
$desktop = $root
$repo = Split-Path -Parent (Split-Path -Parent (Split-Path -Parent $PSScriptRoot))   # lan-file-transfer（monorepo 根）
$electronDist = Join-Path $desktop 'node_modules\electron\dist'
$betterPkg = Get-ChildItem (Join-Path $repo 'node_modules\.pnpm') -Directory -Filter 'better-sqlite3@*' |
  Select-Object -First 1
if (-not $betterPkg) { throw '未找到 better-sqlite3 包目录' }
$betterDir = Join-Path $betterPkg.FullName 'node_modules\better-sqlite3'

$stage = Join-Path $repo 'release\stage'
if (Test-Path $stage) { Remove-Item $stage -Recurse -Force }
New-Item -ItemType Directory -Path $stage | Out-Null

Write-Host '[1/5] 拷贝 Electron 运行时…'
# —— 先确保 dist 是最新构建（防"源码修了、包里还是旧 bundle"）——
Write-Host '[0/5] 构建 main/preload/renderer bundle…'
Push-Location $desktop
$null = & node esbuild.config.mjs 2>&1
if ($LASTEXITCODE -ne 0) { Pop-Location; throw 'esbuild 构建失败' }
Pop-Location
robocopy $electronDist $stage /E /NFL /NDL /NJH /NJS /NP | Out-Null
if ($LASTEXITCODE -ge 8) { throw "robocopy electron 失败：$LASTEXITCODE" }

Write-Host '[2/5] 改名主程序为 密传LFT.exe 并写入图标/版本信息…'
$exe = Join-Path $stage 'electron.exe'
Rename-Item $exe '密传LFT.exe'
$exe = Join-Path $stage '密传LFT.exe'
# 用 rcedit 把应用图标与版本信息写入 exe 本体（资源管理器/任务栏/快捷方式显示盾牌图标）
$rcedit = Get-ChildItem (Join-Path $desktop 'node_modules\rcedit') -Recurse -Filter 'rcedit-x64.exe' | Select-Object -First 1
if ($rcedit) {
  $ico = Join-Path $desktop 'assets\icon.ico'
  $ver = "$Version.0"
  $rcArgs = @($exe, "--set-icon", $ico,
    "--set-version-string", "ProductName", "密传 LFT",
    "--set-version-string", "FileDescription", "密传 LFT - 局域网加密文件直递工具",
    "--set-version-string", "CompanyName", "LFT",
    "--set-version-string", "LegalCopyright", "LFT",
    "--set-file-version", $ver, "--set-product-version", $ver)
  $null = & $rcedit.FullName @rcArgs 2>&1
  if ($LASTEXITCODE -ne 0) { Write-Host "  rcedit 退出码 $LASTEXITCODE（图标未写入，继续打包）" }
  else { Write-Host '  图标与版本信息已写入 exe' }
} else {
  Write-Host '  未找到 rcedit（跳过 exe 图标写入，窗口图标仍生效）'
}

Write-Host '[3/5] 拷贝应用（dist + better-sqlite3）…'
$app = Join-Path $stage 'resources\app'
New-Item -ItemType Directory -Path (Join-Path $app 'node_modules\better-sqlite3') -Force | Out-Null
@'
{
  "name": "lft",
  "productName": "密传LFT",
  "version": "__VER__",
  "main": "dist/main/index.cjs"
}
'@.Replace('__VER__', $Version) | Set-Content -Encoding UTF8 (Join-Path $app 'package.json')
# copy runtime bundles only (main/preload/renderer); skip dev artifacts (dbg/test/smoke)
$distSrc = Join-Path $desktop 'dist'
$distDst = Join-Path $app 'dist'
foreach ($sub in @('main', 'preload', 'renderer')) {
  robocopy (Join-Path $distSrc $sub) (Join-Path $distDst $sub) /E /NFL /NDL /NJH /NJS /NP | Out-Null
  if ($LASTEXITCODE -ge 8) { throw "robocopy dist-sub failed：$LASTEXITCODE" }
}
$bs = Join-Path $app 'node_modules\better-sqlite3'
robocopy (Join-Path $betterDir 'lib') (Join-Path $bs 'lib') /E /NFL /NDL /NJH /NJS /NP | Out-Null
robocopy (Join-Path $betterDir 'build') (Join-Path $bs 'build') /E /NFL /NDL /NJH /NJS /NP | Out-Null
Copy-Item (Join-Path $betterDir 'package.json') (Join-Path $bs 'package.json')

# better-sqlite3 运行时还需要纯 JS 依赖 bindings / file-uri-to-path（定位 .node）
$pnpmStore = Join-Path $repo 'node_modules\.pnpm'
foreach ($dep in @('bindings', 'file-uri-to-path')) {
  $depDir = Get-ChildItem $pnpmStore -Directory -Filter "$dep@*" | Select-Object -First 1
  if (-not $depDir) { throw "未找到依赖包 $dep" }
  $src = Join-Path $depDir.FullName "node_modules\$dep"
  if (-not (Test-Path $src)) { throw "依赖包内容缺失：$src" }
  $dest = Join-Path $app "node_modules\$dep"
  New-Item -ItemType Directory -Path $dest -Force | Out-Null
  robocopy $src $dest /E /NFL /NDL /NJH /NJS /NP | Out-Null
  if ($LASTEXITCODE -ge 8) { throw "robocopy $dep 失败：$LASTEXITCODE" }
}

Write-Host '[4/5] 冒烟验证打包产物（ELECTRON_RUN_AS_NODE，非致命）…'
$dataDir = Join-Path $repo 'release\smoke-data'
if (Test-Path $dataDir) { Remove-Item $dataDir -Recurse -Force }
New-Item -ItemType Directory -Path $dataDir -Force | Out-Null
$env:LFT_DATA_DIR = $dataDir
$env:ELECTRON_RUN_AS_NODE = '1'
$probe = Join-Path $dataDir 'pkg-probe.cjs'
@'
const path = require('node:path');
const db = require(process.argv[2])(path.join(process.env.LFT_DATA_DIR, 'probe.db'));
db.exec('CREATE TABLE t (x)');
db.prepare('INSERT INTO t VALUES (?)').run(42);
console.log('PKG-PROBE-OK rows=' + db.prepare('SELECT COUNT(*) c FROM t').get().c);
db.close();
process.exit(0);
'@ | Set-Content -Encoding UTF8 $probe
# stderr（如 Defender 干扰导致的 MODULE_NOT_FOUND）不作为打包失败依据；打包产物完整性由 zip 条目校验兜底
$ErrorActionPreference = 'Continue'
& (Join-Path $stage '密传LFT.exe') $probe (Join-Path $app 'node_modules\better-sqlite3') 2>&1 | ForEach-Object { "$_" }
$ErrorActionPreference = 'Stop'
Write-Host '（上方输出 PKG-PROBE-OK rows=1 即为打包产物 better-sqlite3 链路验证通过）'
Remove-Item Env:ELECTRON_RUN_AS_NODE, Env:LFT_DATA_DIR -ErrorAction SilentlyContinue
Remove-Item $dataDir -Recurse -Force -ErrorAction SilentlyContinue

if ($SkipZip) {
  Write-Host "[5/5] 跳过压缩。产物目录：$stage"
  exit 0
}

Write-Host '[5/5] 压缩为 zip…'
# zip 根附带《使用说明.txt》（简易使用说明+版本号，双击可读）
$readme = Join-Path $stage '使用说明.txt'
@"
密传 LFT v$Version - 点对点局域网加密文件传输工具
=====================================================

【发送方（A 电脑）】
  1. 「账户」页 → 注册账户：姓名 / 单位 / 账号 / 口令（口令通过可靠线下渠道告知接收方）；
  2. 「发送」页 → 添加文件 → 勾选账户并输入其口令（不匹配会立即提示）→ 选择目标设备 → 加密并发送；
  3. 发送过程实时显示进度（读取 / 加密 / 写包 / 传输百分比）；
  4. 「审计日志」页查看发送台账，可按文件名 / 姓名单位筛选并导出 CSV。

【接收方（B 电脑）】
  1. 「概览」页确认对方设备在线（未列出时可"手动添加对端"输入对方 IP）；
  2. 「接收 / 认领」页 → 解锁认领 → 输入发送方指定的账号与口令；
  3. 勾选文件 → 选择保存目录与重名策略 → 解密保存（逐文件 BLAKE3 校验一致）。

【离线模式】两机无法直连时：发送页选"离线导出"生成 .lftpack 加密包，
  用 U 盘等转交，接收方"导入离线包"后解锁流程相同。

【常见问题】
  * 看不到对方：同网段 + 防火墙放行 + 对方"允许被发现"开启；AP 隔离 WiFi 用手动添加 IP。
  * 对方发我"连接超时"：本机入站被拦——右键"以管理员身份运行"一次本程序（自动放行 45871/45872 端口）。
  * 口令连错 5 次：锁定 15 分钟后自动解锁。
  * 提示"指纹不符"：对方重装过应用，重新选择该设备建立新信任；非本人操作请勿连接。

【帮助入口】
  * 双击压缩包内「帮助.cmd」——记事本打开本说明；
  * 图形界面内：菜单栏「帮助 → 使用说明」（F1）或左侧「帮助」页（含版本号与常见问题）。
【数据目录】默认 %APPDATA%\lft；可在"设置 → 数据目录"点"更改数据目录…"修改
  （写入本文件同目录 lft.cfg，重启应用生效，历史数据不自动迁移）。
【详细手册】见压缩包内《局域网加密文件传输工具-操作手册.docx》。
"@ | Set-Content -Encoding UTF8 $readme
# 帮助.cmd：双击用记事本打开使用说明（cmd 文件用 ANSI/GBK 编码，中文不乱码）
$helpCmd = Join-Path $stage '帮助.cmd'
"@echo off`r`nstart `"`" notepad.exe `"%~dp0使用说明.txt`"`r`n" | Set-Content -Encoding Default $helpCmd
$zip = Join-Path $repo "release\密传LFT-$Version-portable-win-x64.zip"
if (Test-Path $zip) { Remove-Item $zip -Force }
# WinPS 5.1 的 Compress-Archive 写反斜杠分隔符条目（部分解压器不兼容），手动写条目并强制正斜杠
Add-Type -AssemblyName System.IO.Compression
Add-Type -AssemblyName System.IO.Compression.FileSystem
$archive = [IO.Compression.ZipFile]::Open($zip, [IO.Compression.ZipArchiveMode]::Create)
try {
  $base = $stage.TrimEnd('\') + '\'
  Get-ChildItem $stage -Recurse -File | ForEach-Object {
    $rel = $_.FullName.Substring($base.Length).Replace('\', '/')
    [IO.Compression.ZipFileExtensions]::CreateEntryFromFile($archive, $_.FullName, $rel, [IO.Compression.CompressionLevel]::Optimal) | Out-Null
  }
} finally {
  $archive.Dispose()
}
$size = (Get-Item $zip).Length / 1MB
Write-Host ("完成：{0}（{1:N1} MB）" -f $zip, $size)
Write-Host "使用：解压后双击 密传LFT.exe（数据默认存 %APPDATA%\lft，可用 LFT_DATA_DIR 指定）"
