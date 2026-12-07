# 密传 LFT 打包与发布指南 · Packaging & Release Guide

> 双语对照：每节先中文，后 English。本文面向需要从源码构建可分发安装包的开发/运维人员。
> Bilingual: each section gives Chinese first, then English. Intended for developers/operators building distributable artifacts from source.

---

## 0. 前置条件 · Prerequisites

**中文**

| 依赖 | 版本 | 说明 |
|---|---|---|
| Node.js | ≥ 20.18（建议 22 LTS） | `node -v` 验证 |
| pnpm | 9.x | 不在 PATH 时：`node <pnpm.mjs 路径> -r <命令>`（下文以 `pnpm` 代称） |
| Git | 任意近期版本 | 获取源码 |
| 7-Zip / 资源管理器 | — | 解压产物（Windows 便携版为 zip） |

网络受限环境（国内镜像）：

```powershell
# pnpm 走 npmmirror
pnpm config set registry https://registry.npmmirror.com
# Electron 二进制走 npmmirror（默认从 github.com 下载）
$env:ELECTRON_MIRROR = "https://npmmirror.com/mirrors/electron/"
```

**English**

| Dependency | Version | Notes |
|---|---|---|
| Node.js | ≥ 20.18 (22 LTS recommended) | verify with `node -v` |
| pnpm | 9.x | if pnpm is not on PATH: `node <path\to\pnpm.mjs> -r <cmd>` |
| Git | any recent | fetch the source |
| Unzip tool | — | artifacts are plain zip/tar.gz |

Restricted-network environments (CN mirrors):

```powershell
pnpm config set registry https://registry.npmmirror.com
$env:ELECTRON_MIRROR = "https://npmmirror.com/mirrors/electron/"
```

---

## 1. 获取源码与安装依赖 · Get Source & Install

**中文**

```powershell
git clone https://github.com/akirasen/lan-file-transfer.git
cd lan-file-transfer

# 安装 workspace 依赖（core + desktop）。跳过生命周期脚本以避开沙箱/代理环境的 postinstall 下载问题
pnpm install --ignore-scripts

# 手动补齐 electron 运行时（若 postinstall 被跳过）
node node_modules\electron\install.js   # 需先设置 ELECTRON_MIRROR（见 §0）
```

**English**

```powershell
git clone https://github.com/akirasen/lan-file-transfer.git
cd lan-file-transfer

# Install workspace deps (core + desktop). --ignore-scripts avoids postinstall downloads in sandboxed/proxied networks
pnpm install --ignore-scripts

# Fetch the Electron runtime manually if postinstall was skipped
node node_modules\electron\install.js   # set ELECTRON_MIRROR first (see §0)
```

---

## 2. 构建 · Build

**中文**（在仓库根目录执行）

```powershell
# 1) core 密码学库 → dist（desktop 运行时引用其产物）
pnpm --dir packages/core run build

# 2) desktop：typecheck + 全量测试（core 60 用例 + desktop 26 用例）
pnpm --dir packages/core run typecheck
node apps/desktop/node_modules/typescript/bin/tsc --noEmit -p packages/core
node apps/desktop/node_modules/typescript/bin/tsc --noEmit -p apps/desktop
node apps/desktop/run-tests.mjs          # 输出 "# [run-tests] finish pass=26 fail=0"

# 3) renderer / main / preload bundle（esbuild 三目标）
node apps/desktop/esbuild.config.mjs     # 输出 "bundle ok"
```

**English** (run at repo root)

```powershell
# 1) core crypto library → dist (consumed by desktop at runtime)
pnpm --dir packages/core run build

# 2) desktop: typecheck + full test suite (60 core + 26 desktop cases)
pnpm --dir packages/core run typecheck
node apps/desktop/node_modules/typescript/bin/tsc --noEmit -p packages/core
node apps/desktop/node_modules/typescript/bin/tsc --noEmit -p apps/desktop
node apps/desktop/run-tests.mjs          # prints "# [run-tests] finish pass=26 fail=0"

# 3) renderer / main / preload bundles (three esbuild targets)
node apps/desktop/esbuild.config.mjs     # prints "bundle ok"
```

---

## 3. Windows 便携版打包 · Windows Portable Package

**中文**

```powershell
powershell.exe -ExecutionPolicy Bypass -File apps\desktop\scripts\package.ps1 -Version 1.0.10
```

脚本流程（自动完成，产物在 `release\`）：

1. 重跑 esbuild（防"源码已修、包内仍旧 bundle"）；
2. 复制 Electron 运行时到 `release\stage\`，改名 `密传LFT.exe`，rcedit 写入盾牌图标与版本资源（ProductName=密传 LFT，FileVersion=1.0.10.0）；
3. 组装 `resources\app\`：生成最小 package.json（注入真实版本号）、仅拷贝 `dist\{main,preload,renderer}` 三个运行时目录（调试物不入包）、装入 better-sqlite3 **electron-v128 ABI 预编译二进制**及其纯 JS 依赖（bindings/file-uri-to-path）；
4. PKG-PROBE 冒烟：用打包产物自身跑 better-sqlite3 建库写读（`PKG-PROBE-OK rows=1`）；
5. 生成 zip 根的《使用说明.txt》（简易使用说明+版本号）与《帮助.cmd》（双击用记事本打开说明）；
6. 手写 ZipArchive 条目压缩（强制正斜杠条目名，兼容全部解压器）→ `release\密传LFT-1.0.10-portable-win-x64.zip`（约 109 MB）。

**English**

```powershell
powershell.exe -ExecutionPolicy Bypass -File apps\desktop\scripts\package.ps1 -Version 1.0.10
```

What the script does (artifacts land in `release\`):

1. Re-runs esbuild (guards against "source fixed, stale bundle in package");
2. Copies the Electron runtime to `release\stage\`, renames it `密传LFT.exe`, and writes the shield icon + version resources via rcedit;
3. Assembles `resources\app\`: a minimal generated package.json (real version injected), only the three runtime dirs `dist\{main,preload,renderer}` (no debug artifacts), and better-sqlite3 **prebuilt for electron-v128 ABI** plus its pure-JS deps (bindings / file-uri-to-path);
4. PKG-PROBE smoke test: builds/reads a SQLite database with the packaged binary (`PKG-PROBE-OK rows=1`);
5. Generates `使用说明.txt` (quick-start + version) and `帮助.cmd` (opens the notes in Notepad) at zip root;
6. Zips via hand-written ZipArchive entries (forward-slash names for universal extractor compatibility) → `release\密传LFT-1.0.10-portable-win-x64.zip` (~109 MB).

> **首次启动提示 First-run note**：Windows Defender 可能提示未知发布者（未购买代码签名证书）。点"更多信息 → 仍要运行"。应用启动时会尝试 netsh 放行 45871/45872 入站端口（需管理员权限一次）。
> Windows Defender may warn about an unknown publisher (no code-signing certificate). Choose "More info → Run anyway". On first launch the app attempts to open inbound ports 45871/45872 via netsh (run as administrator once).

---

## 4. 统信 UOS / Linux 打包 · UOS/Linux Package

**中文**

```powershell
powershell.exe -ExecutionPolicy Bypass -File apps\desktop\scripts\package-linux.ps1 -Version 1.0.10
# 产物：release/密传LFT-1.0.10-uos-linux-x64.tar.gz
```

要点：目标系统 glibc ≥ 2.31（UOS V25 基线）；better-sqlite3 使用 **electron-v128 ABI 预编译二进制**；包内含 `lft.sh` 启动器（自动 glibc 自检与环境检查，无 BOM + LF 行尾）；Electron Linux 二进制由脚本从 npmmirror 拉取（`release\dl\` 缓存）。数据目录默认 `~/.config/lft`。
**English**
```powershell
powershell.exe -ExecutionPolicy Bypass -File apps\desktop\scripts\package-linux.ps1 -Version 1.0.10
# output: release/密传LFT-1.0.10-uos-linux-x64.tar.gz
```
Notes: target glibc >= 2.31 (UOS V25 baseline); better-sqlite3 ships the electron-v128 ABI prebuild; the archive contains an lft.sh launcher with glibc/environment self-check (UTF-8 no BOM, LF line endings); the Electron Linux binary is fetched from npmmirror by the script (cached under release\dl\). Data dir defaults to ~/.config/lft.

---

## 5. 产物校验 · Verification Checklist

**中文**

| 检查 | 通过标准 |
|---|---|
| 测试 | `node apps/desktop/run-tests.mjs` → `pass=26 fail=0`；core → `pass 60` |
| PKG-PROBE | 打包日志含 `PKG-PROBE-OK rows=1` |
| zip 条目 | 112 条目左右；含 `使用说明.txt`、`帮助.cmd`、`resources/app/dist/main/index.cjs` |
| CLI | `ELECTRON_RUN_AS_NODE=1 密传LFT.exe resources/app/dist/main/index.cjs --version` → `密传 LFT v1.0.10` |
| GUI | 双击启动：概览页显示版本号/本机 IP/监听中；菜单栏中文；帮助页可打开 |
| 冒烟 | 两台机器（或同机双数据目录）互见、互发、解锁认领、台账留痕 |

**English**

| Check | Pass criteria |
|---|---|
| Tests | `node apps/desktop/run-tests.mjs` → `pass=26 fail=0`; core → `pass 60` |
| PKG-PROBE | packaging log contains `PKG-PROBE-OK rows=1` |
| zip entries | ~112 entries; includes `使用说明.txt`, `帮助.cmd`, `resources/app/dist/main/index.cjs` |
| CLI | `ELECTRON_RUN_AS_NODE=1 密传LFT.exe resources/app/dist/main/index.cjs --version` → `密传 LFT v1.0.10` |
| GUI | launch by double-click: Overview shows version / local IP / listening; Chinese menus; Help page opens |
| Smoke | two machines (or two data dirs on one box) discover, transfer, claim, and both ledgers record |

---

## 6. 常见问题 · Troubleshooting

**中文**

| 症状 | 处理 |
|---|---|
| `pnpm : 无法将"pnpm"项识别为 cmdlet` | pnpm 不在 PATH：用 `node <全局>\pnpm.mjs ...` 或 `npm i -g pnpm` |
| Electron postinstall 下载超时 | 设 `$env:ELECTRON_MIRROR="https://npmmirror.com/mirrors/electron/"` 后 `node node_modules\electron\install.js` |
| better-sqlite3 ABI 报错（NODE_MODULE_VERSION 不匹配） | 必须用打包脚本内指定的预编译版本：Windows=electron-v128（Electron 32），测试运行用 `ELECTRON_RUN_AS_NODE=1`（同一 .node 两用） |
| postinstall 报 EPERM（-4048） | 沙箱/杀软拦截子进程管道：`pnpm install --ignore-scripts` + 手动补下载（见 §1） |
| 打包脚本报中文乱码/ParserError | 含中文的 .ps1 必须带 UTF-8 BOM（脚本已内置 BOM 写回；勿用无 BOM 编辑器另存） |
| Defender 锁定刚生成的 .cjs 致冒烟失败 | 非致命（脚本自动降级）；重跑一次即可，产物完整性以 zip 校验为准 |
| 压缩包解压后目录名乱码 | 本包 zip 条目为 UTF-8 名称，WinRAR/7-Zip/资源管理器均可正常解码；勿用只支持 GBK 的老解压器 |

**English**

| Symptom | Fix |
|---|---|
| `pnpm : command not found` | pnpm not on PATH: run `node <path>\pnpm.mjs ...` or `npm i -g pnpm` |
| Electron postinstall download times out | set `$env:ELECTRON_MIRROR="https://npmmirror.com/mirrors/electron/"` then `node node_modules\electron\install.js` |
| better-sqlite3 ABI error (NODE_MODULE_VERSION mismatch) | use exactly the prebuild pinned by the packaging script: Windows = electron-v128 (Electron 32); tests run with `ELECTRON_RUN_AS_NODE=1` (one .node binary serves both) |
| postinstall fails with EPERM (-4048) | sandbox/AV blocks spawned piped processes: `pnpm install --ignore-scripts` + manual fetch (see §1) |
| Packaging script garbles Chinese / ParserError | .ps1 files containing Chinese MUST be UTF-8 **with BOM** (the script self-heals; do not re-save without BOM) |
| Defender locks a freshly-written .cjs and smoke fails | non-fatal (auto-degraded); just re-run — zip entry verification is the source of truth |
| Garbled directory names after unzip | zip entry names are UTF-8; WinRAR/7-Zip/Explorer all decode correctly; avoid legacy GBK-only extractors |

---

## 7. 发布清单 · Release Checklist

**中文**

1. 更新 `apps/desktop/package.json` 与 UOS 脚本参数中的版本号；
2. 跑全量测试（§2），typecheck 双包 0 错误；
3. 打 Windows zip（§3）+ UOS tar.gz（§4）；
4. 执行 §5 校验清单全部通过；
5. 同步：操作手册版本号、`docs/09` 版本演进表、使用说明.txt 中的版本；
6. 发布产物 + 手册 DOCX 归档至内部分发点；tag：`git tag v1.0.10 && git push --tags`。

**English**

1. Bump the version in `apps/desktop/package.json` and the UOS build script argument;
2. Run the full test suite (§2); both packages must typecheck clean;
3. Build the Windows zip (§3) and UOS tar.gz (§4);
4. Pass every item of §5;
5. Sync versions: operations manual, `docs/09` evolution table, `使用说明.txt`;
6. Publish artifacts + manual DOCX to your distribution point; tag with `git tag v1.0.10 && git push --tags`.
