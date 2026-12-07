# 密传 LFT 统信 UOS / Linux 便携版打包（linux-x64）：
#   产出 release/密传LFT-<ver>-uos-linux-x64.tar.gz
#   结构：lft-linux-x64/{密传LFT(=electron), lft.sh, resources/app/{package.json,dist,node_modules}}
# 依赖：release/dl 下的 electron linux zip 与 better-sqlite3 linux prebuild（脚本自动下载，npmmirror 优先）
# 用法：powershell -File scripts/package-linux.ps1 [-Version 1.0.5]
param(
  [string]$Version = '1.0.5'
)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot            # apps/desktop
$desktop = $root
$repo = Split-Path -Parent (Split-Path -Parent (Split-Path -Parent $PSScriptRoot))   # monorepo 根
$dl = Join-Path $repo 'release\dl'
New-Item -ItemType Directory -Path $dl -Force | Out-Null

$electronVer = '32.3.3'
$electronZip = Join-Path $dl "electron-v$electronVer-linux-x64.zip"
$betterVer = 'v12.4.1'
$betterTgz = Join-Path $dl "better-sqlite3-$betterVer-electron-v128-linux-x64.tar.gz"

function Save-Url([string]$url, [string]$dest) {
  if (Test-Path $dest) { Write-Host "  已缓存：$(Split-Path -Leaf $dest)"; return }
  Write-Host "  下载 $url …"
  $code = & node -e "fetch(process.argv[1]).then(async r=>{if(!r.ok){console.error('HTTP '+r.status);process.exit(2)}const fs=require('fs');fs.writeFileSync(process.argv[2],Buffer.from(await r.arrayBuffer()));console.log('OK');}).catch(e=>{console.error(e.message);process.exit(1)})" $url $dest
  if ($LASTEXITCODE -ne 0) { throw "下载失败：$url" }
}

Write-Host '[0/5] 构建并下载 linux 运行时资产…'
Push-Location $desktop
$null = & node esbuild.config.mjs 2>&1
if ($LASTEXITCODE -ne 0) { Pop-Location; throw 'esbuild 构建失败' }
Pop-Location
Save-Url "https://npmmirror.com/mirrors/electron/$electronVer/electron-v$electronVer-linux-x64.zip" $electronZip
# better-sqlite3 linux 预编译：npmmirror binary 镜像优先，github 兜底
$bsUrl1 = "https://registry.npmmirror.com/-/binary/better-sqlite3/$betterVer/better-sqlite3-$betterVer-electron-v128-linux-x64.tar.gz"
$bsUrl2 = "https://github.com/WiseLibs/better-sqlite3/releases/download/$betterVer/better-sqlite3-$betterVer-electron-v128-linux-x64.tar.gz"
try { Save-Url $bsUrl1 $betterTgz } catch { Save-Url $bsUrl2 $betterTgz }
if ((Get-Item $betterTgz).Length -lt 1MB) { throw 'better-sqlite3 linux prebuild 体积异常' }

$stage = Join-Path $repo 'release\stage-linux'
if (Test-Path $stage) { Remove-Item $stage -Recurse -Force }
$app = Join-Path $stage 'lft-linux-x64'
New-Item -ItemType Directory -Path $app -Force | Out-Null

Write-Host '[1/5] 解压 Electron linux-x64 运行时…'
$electronTmp = Join-Path $dl "electron-linux-unpack"
if (Test-Path $electronTmp) { Remove-Item $electronTmp -Recurse -Force }
Expand-Archive -Path $electronZip -DestinationPath $electronTmp -Force
Get-ChildItem $electronTmp | ForEach-Object {
  Copy-Item $_.FullName -Destination $app -Recurse -Force
}
Rename-Item (Join-Path $app 'electron') '密传LFT'

Write-Host '[2/5] 解压 better-sqlite3 linux 预编译（electron-v128 ABI）…'
$bsTmp = Join-Path $dl "better-sqlite3-linux-unpack"
if (Test-Path $bsTmp) { Remove-Item $bsTmp -Recurse -Force }
New-Item -ItemType Directory -Path $bsTmp -Force | Out-Null
& tar -xzf $betterTgz -C $bsTmp
if ($LASTEXITCODE -ne 0) { throw 'better-sqlite3 prebuild 解包失败' }
$bsNode = Join-Path $bsTmp 'build\Release\better_sqlite3.node'
if (-not (Test-Path $bsNode)) { throw "未找到 $($bsNode)" }

Write-Host '[3/5] 组装 resources/app（dist + linux 版 better-sqlite3）…'
$appRes = Join-Path $app 'resources\app'
New-Item -ItemType Directory -Path (Join-Path $appRes 'node_modules\better-sqlite3') -Force | Out-Null
@'
{
  "name": "lft",
  "productName": "密传LFT",
  "version": "__VER__",
  "main": "dist/main/index.cjs"
}
'@.Replace('__VER__', $Version) | Set-Content -Encoding UTF8 (Join-Path $appRes 'package.json')
robocopy (Join-Path $desktop 'dist') (Join-Path $appRes 'dist') /E /NFL /NDL /NJH /NJS /NP | Out-Null
if ($LASTEXITCODE -ge 8) { throw "robocopy dist 失败：$LASTEXITCODE" }
$betterPkg = Get-ChildItem (Join-Path $repo 'node_modules\.pnpm') -Directory -Filter 'better-sqlite3@*' | Select-Object -First 1
if (-not $betterPkg) { throw '未找到 better-sqlite3 包目录' }
$betterDir = Join-Path $betterPkg.FullName 'node_modules\better-sqlite3'
$bs = Join-Path $appRes 'node_modules\better-sqlite3'
robocopy (Join-Path $betterDir 'lib') (Join-Path $bs 'lib') /E /NFL /NDL /NJH /NJS /NP | Out-Null
New-Item -ItemType Directory -Path (Join-Path $bs 'build\Release') -Force | Out-Null
Copy-Item $bsNode (Join-Path $bs 'build\Release\better_sqlite3.node') -Force
Copy-Item (Join-Path $betterDir 'package.json') (Join-Path $bs 'package.json') -Force
# 运行时纯 JS 依赖 bindings / file-uri-to-path（better-sqlite3 用它定位 .node）
$pnpmStore = Join-Path $repo 'node_modules\.pnpm'
foreach ($dep in @('bindings', 'file-uri-to-path')) {
  $depDir = Get-ChildItem $pnpmStore -Directory -Filter "$dep@*" | Select-Object -First 1
  if (-not $depDir) { throw "未找到依赖包 $dep" }
  $src = Join-Path $depDir.FullName "node_modules\$dep"
  if (-not (Test-Path $src)) { throw "依赖包内容缺失：$src" }
  $dest = Join-Path $appRes "node_modules\$dep"
  New-Item -ItemType Directory -Path $dest -Force | Out-Null
  robocopy $src $dest /E /NFL /NDL /NJH /NJS /NP | Out-Null
  if ($LASTEXITCODE -ge 8) { throw "robocopy $dep 失败：$LASTEXITCODE" }
}

Write-Host '[4/5] 写启动脚本 lft.sh（含 glibc 基线检查）…'
$sh = @'
#!/bin/sh
# 密传 LFT 启动脚本（统信 UOS / Linux x64）
DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
# Electron 32（Chromium 128）要求 glibc >= 2.31；统信 UOS V20(glibc 2.28) 不满足，V25 满足
GLIBC_MINOR=$(ldd --version 2>/dev/null | awk 'NR==1{print $NF}')
GLIBC_MAJOR=${GLIBC_MINOR%%.*}
GLIBC_TAIL=${GLIBC_MINOR#*.}
if [ "$GLIBC_MAJOR" -lt 2 ] || { [ "$GLIBC_MAJOR" -eq 2 ] && [ "$GLIBC_TAIL" -lt 31 ]; } then
  echo "glibc 版本过低（当前 $GLIBC_MINOR，需要 >= 2.31）。"
  echo "统信 UOS V20（glibc 2.28）无法运行本版本；请使用 UOS V25 或联系提供者获取低基线版本。"
  exit 1
fi
exec "$DIR/密传LFT" --no-sandbox "$@"
'@
# 用 LF 行尾写 shell 脚本（Windows CRLF 会让 /bin/sh 报错）
$sh.Replace("`r`n", "`n") | Set-Content -Encoding UTF8 -NoNewline (Join-Path $app 'lft.sh')

Write-Host '[5/5] 打包 tar.gz（手写 tar 流：文件 0755/目录 0755 权限位原生保留）…'
$out = Join-Path $repo "release\密传LFT-$Version-uos-linux-x64.tar.gz"
if (Test-Path $out) { Remove-Item $out -Force }
& node (Join-Path $PSScriptRoot 'pack-tar.mjs') $stage $out
if ($LASTEXITCODE -ne 0) { throw "tar 打包失败：$LASTEXITCODE" }
$size = (Get-Item $out).Length / 1MB
Write-Host ("完成：{0}（{1:N1} MB）" -f $out, $size)
Write-Host "使用：tar xzf 解压后运行 lft.sh（数据默认存 ~/.config/lft，可用 LFT_DATA_DIR 指定；UOS 文件管理器双击 lft.sh 选运行/在终端中运行）"