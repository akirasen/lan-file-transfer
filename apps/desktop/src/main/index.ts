/**
 * 密传 LFT 主进程入口（M6/M7 完整接线版）：
 * 存储 + 设备身份 + TLS 证书（持久化） + 审计链 + 监听服务（LftServer）
 * + 发现服务（DiscoveryService） + 发送/认领服务 + 全量 IPC + 渲染页面加载。
 */
import { app, BrowserWindow, dialog, ipcMain, Menu, safeStorage, shell } from 'electron';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { randomKey32, LftError, type ManifestObj } from '@lft/core';
import {
  openDatabase,
  ensureDefaultSettings,
  ensureDeviceIdentity,
  initAuditChain,
  appendAudit,
  aeadBox,
  safeStorageBox,
  getSetting,
  getSettingWithDefault,
  setSetting,
  listAccounts,
  createAccount,
  unlockAccount,
  changeAccountPassword,
  setAccountStatus,
  listPackages,
  listPackageFiles,
  listLedger,
  clearKnownPeers,
  type SecretBox,
  type Db,
} from './store/index.ts';
import { verifyAuditChain, queryAudit } from './store/auditlog.ts';
import { upsertPeerSeen, listKnownPeers, type KnownPeer } from './store/peers.ts';
import type { DeviceIdentity } from './store/device.ts';
import { generateDeviceCert, type DeviceCert } from './net/certs.ts';
import { LftServer } from './net/server.ts';
import { DiscoveryService, type PeerInfo } from './net/discovery.ts';
import { SendService, collectPaths, type SendItem, type StartSendInput, type StartSendResult, type SendProgress } from './services/send.ts';
import { ClaimManager, type UnlockResult, type ClaimedFile } from './claim.ts';

// 主进程打包产物为 CJS（Electron 32 的 ESM 互操作有已知崩溃），故用 __dirname 而非 import.meta.url
const here = __dirname;

let db: Db;
let identity: DeviceIdentity;
let cert: DeviceCert;
let server: LftServer | null = null;
let discovery: DiscoveryService | null = null;
let sender: SendService | null = null;
let claimManager: ClaimManager | null = null;
let dataDirGlobal = '';

// —— 命令行入口：--help / -h（简易使用说明+版本号）、--version / -v（版本号）——
// 双击启动无参数，正常进 GUI；集成测试/脚本可用 CLI 获取版本。
const CLI_HELP = [
  '密传 LFT - 点对点局域网加密文件传输工具 v' + app.getVersion(),
  '',
  '用法：',
  '  双击 密传LFT.exe        启动图形界面（帮助见菜单栏「帮助 → 使用说明」或左侧「帮助」页）',
  '  本说明（开发模式）：',
  '    ELECTRON_RUN_AS_NODE=1 密传LFT.exe resources/app/dist/main/index.cjs --help',
  '    ELECTRON_RUN_AS_NODE=1 密传LFT.exe resources/app/dist/main/index.cjs --version',
  '',
  '简易使用说明：',
  '  发送方（A 电脑）：',
  '    1. 「账户」页注册账户（姓名 / 单位 / 账号 / 口令），口令线下告知接收方；',
  '    2. 「发送」页添加文件，勾选账户并输入其口令，选择目标设备后点「加密并发送」；',
  '       无网络直连条件时可选「离线导出」生成 .lftpack 加密包用 U 盘转交。',
  '  接收方（B 电脑）：',
  '    1. 「接收 / 认领」页点「解锁认领…」，输入发送方指定的账号与口令；',
  '    2. 勾选文件、选择保存目录后「解密保存所选」（逐文件 BLAKE3 校验）。',
  '',
  '收发台账与审计日志：双方均可查看，支持筛选与导出（CSV / JSON）。',
  '端口：TCP 45871（传输）、UDP 45872（发现），可在「设置」页修改监听端口。',
  '',
  '图形界面内「帮助」页含完整说明与常见问题。',
].join('\n');
{
  const argv = process.argv.slice(1);
  if (argv.includes('--help') || argv.includes('-h') || argv.includes('/?')) {
    console.log(CLI_HELP);
    app.exit(0);
  }
  if (argv.includes('--version') || argv.includes('-v')) {
    console.log('密传 LFT v' + app.getVersion());
    app.exit(0);
  }
}

/** 应用菜单中文化（文件/编辑/视图/窗口/帮助）；帮助菜单含“使用说明”与“关于”（版本号） */
function setupAppMenu(): void {
  const menu = Menu.buildFromTemplate([
    {
      label: '文件',
      submenu: [{ label: '退出', accelerator: 'CmdOrCtrl+Q', click: () => app.quit() }],
    },
    {
      label: '编辑',
      submenu: [
        { label: '撤销', role: 'undo' },
        { label: '重做', role: 'redo' },
        { type: 'separator' },
        { label: '剪切', role: 'cut' },
        { label: '复制', role: 'copy' },
        { label: '粘贴', role: 'paste' },
        { label: '全选', role: 'selectAll' },
      ],
    },
    {
      label: '视图',
      submenu: [
        { label: '重新加载', role: 'reload' },
        { label: '强制重新加载', role: 'forceReload' },
        { label: '开发者工具', role: 'toggleDevTools' },
        { type: 'separator' },
        { label: '放大', role: 'zoomIn' },
        { label: '缩小', role: 'zoomOut' },
        { label: '重置缩放', role: 'resetZoom' },
        { type: 'separator' },
        { label: '全屏', role: 'togglefullscreen' },
      ],
    },
    {
      label: '窗口',
      submenu: [
        { label: '最小化', role: 'minimize' },
        { label: '关闭窗口', role: 'close' },
      ],
    },
    {
      label: '帮助',
      submenu: [
        {
          label: '使用说明',
          accelerator: 'F1',
          click: () => {
            try { mainWindow?.show(); } catch { /* 窗口未创建 */ }
            mainWindow?.webContents.send('app:nav', 'help');
          },
        },
        {
          label: `关于 密传 LFT（v${app.getVersion()}）`,
          click: () => {
            void dialog.showMessageBox({
              type: 'info',
              title: '关于 密传 LFT',
              message: `密传 LFT v${app.getVersion()}`,
              detail:
                '点对点局域网加密文件传输工具\n' +
                '文件不出内网 · 按账户口令端到端加密 · 收发双方自动留痕\n\n' +
                '端口：TCP 45871（传输）/ UDP 45872（发现）\n' +
                '数据目录：' + dataDirGlobal,
              buttons: ['确定'],
            });
          },
        },
      ],
    },
  ]);
  Menu.setApplicationMenu(menu);
}

/** SK_dev 封装策略（docs 03 §4.1）：safeStorage(DPAPI) 可用则用之；否则落库随机密钥的 AEAD 盒 */
function makeSecretBox(): SecretBox {
  try {
    if (safeStorage.isEncryptionAvailable()) return safeStorageBox(safeStorage);
  } catch {
    /* safeStorage 未就绪或不可用 → 退回 AEAD 盒 */
  }
  const keyB64 = 'fallback.key.b64';
  const existing = db.prepare('SELECT value FROM meta WHERE key = ?').get(keyB64) as { value: string } | undefined;
  let key = existing?.value;
  if (!key) {
    key = Buffer.from(randomKey32()).toString('base64');
    db.prepare('INSERT INTO meta (key, value) VALUES (?, ?)').run(keyB64, key);
  }
  return aeadBox(new Uint8Array(Buffer.from(key, 'base64')));
}

/** TLS 证书持久化（meta 表，TLS 私钥经 box 封装）——指纹稳定才能支撑对端钉扎 */
async function ensureDeviceCert(box: SecretBox): Promise<DeviceCert> {
  const row = db.prepare('SELECT value FROM meta WHERE key = ?').get('device.cert') as { value: string } | undefined;
  if (row) {
    try {
      const saved = JSON.parse(row.value) as { certPem: string; keyPemEnc: string; spkiDer: string; spkiSha256: string };
      const keyPem = Buffer.from(box.open(Buffer.from(saved.keyPemEnc, 'base64'))).toString('utf8');
      return {
        certPem: saved.certPem,
        keyPem,
        spkiDer: new Uint8Array(Buffer.from(saved.spkiDer, 'base64')),
        spkiSha256: saved.spkiSha256,
      };
    } catch (err) {
      console.warn('[main] 证书恢复失败，将重新生成：', err instanceof Error ? err.message : err);
    }
  }
  const fresh = await generateDeviceCert(identity.deviceName);
  db.prepare('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)').run(
    'device.cert',
    JSON.stringify({
      certPem: fresh.certPem,
      keyPemEnc: Buffer.from(box.seal(Buffer.from(fresh.keyPem, 'utf8'))).toString('base64'),
      spkiDer: Buffer.from(fresh.spkiDer).toString('base64'),
      spkiSha256: fresh.spkiSha256,
    }),
  );
  appendAudit(db, {
    actor: 'system',
    event: 'device.created',
    object: identity.deviceId,
    detail: { kind: 'tls-cert', fp: fresh.spkiSha256 },
  });
  return fresh;
}

/**
 * Windows 防火墙入站放行（best-effort）。
 * 真机缺陷（v1.0.6）：绿色版解压路径一变，Windows 按“程序路径”的放行规则就失效，
 * 对端来连 45871 会被静默丢弃（表现为对方“连接超时”，本机能发出去=出站不受限）。
 * 这里用 netsh 按“端口”添加入站规则（TCP 45871 / UDP 45872），不需要管理员时立即生效；
 * 无管理员权限会失败——静默降级，由 UI 提示手动放行。
 */
function ensureFirewallRules(port: number): void {
  if (process.platform !== 'win32') return;
  const rules: Array<[string, string, string]> = [
    [`密传LFT-TCP${port}`, 'TCP', String(port)],
    [`密传LFT-UDP45872`, 'UDP', '45872'],
  ];
  for (const [name, proto, lport] of rules) {
    const r = spawnSync(
      'netsh',
      ['advfirewall', 'firewall', 'add', 'rule', `name=${name}`, 'dir=in', 'action=allow', `protocol=${proto}`, `localport=${lport}`],
      { timeout: 8000 },
    );
    console.log(`[firewall] ${name}: ${r.status === 0 ? 'ok' : `skip(status=${r.status})`}`);
  }
}

function startNet(): void {
  const listenPort = getSettingWithDefault<number>(db, 'net.listen_port');
  const allowDiscover = getSettingWithDefault<boolean>(db, 'net.allow_discover');
  const enableMdns = getSettingWithDefault<boolean>(db, 'net.enable_mdns');
  server = new LftServer({
    db,
    identity,
    cert,
    inboxDir: path.join(dataDirGlobal, 'inbox'),
    log: (m) => console.log('[net]', m),
  });
  void server.listen(listenPort).then((port) => {
    console.log('[net] listening on', port);
    ensureFirewallRules(port);
    discovery = new DiscoveryService({
      ownDeviceId: identity.deviceId,
      ownName: identity.deviceName,
      ownPort: port,
      ownFp: cert.spkiSha256.slice(0, 32),
      ownPk: identity.pkDev,
      version: app.getVersion(),
      allowSend: allowDiscover, // "允许被发现"=关：不发任何信标，只被动接收
      enableMdns,
    });
    // 发现即落库（跨重启保留"最近可见"对端，解决广播被 AP 隔离拦截后的重连）
    discovery.onPeer((p) => {
      try {
        upsertPeerSeen(db, {
          deviceId: p.deviceId,
          name: p.name,
          spkiSha256: p.fp || '',
          ip: p.ip,
          port: p.port,
          trust: 'paired',
        });
      } catch (e) {
        console.log('[peers] upsert failed:', (e as Error).message);
      }
    });
    discovery.start();
  });
}

/** 停止旧监听/发现服务（端口或发现设置变更时重启用） */
async function stopNet(): Promise<void> {
  try { await discovery?.stop(); } catch { /* 忽略 */ }
  try { await server?.close(); } catch { /* 忽略 */ }
  discovery = null;
  server = null;
}

/** 网络相关设置变更后重启监听与发现（概览页端口/状态即时反映） */
async function restartNet(): Promise<void> {
  await stopNet();
  startNet();
  mainWindow?.webContents.send('app:net-restarted', { port: getSettingWithDefault<number>(db, 'net.listen_port') });
}

/** 本机 IPv4 地址（排除回环），概览页显示 */
function localIps(): string[] {
  const out: string[] = [];
  for (const list of Object.values(os.networkInterfaces())) {
    for (const ni of list ?? []) {
      if (ni.family !== 'IPv4' || ni.internal) continue;
      if (!out.includes(ni.address)) out.push(ni.address);
    }
  }
  return out;
}

function listPeers(): Array<PeerInfo & { online: boolean }> {
  const online = discovery ? discovery.listPeers() : [];
  const out: Array<PeerInfo & { online: boolean }> = online.map((p) => ({ ...p, online: true }));
  const seen = new Set(online.map((p) => p.deviceId));
  // 历史对端（最近可见，可能离线）——保持可选项，重连时直连
  for (const k of listKnownPeers(db)) {
    if (seen.has(k.deviceId)) continue;
    out.push({
      deviceId: k.deviceId,
      name: k.name,
      ip: k.ip,
      port: k.port,
      fp: k.spkiSha256,
      ver: '',
      pk: '',
      seenAt: k.lastSeenAt ? Date.parse(k.lastSeenAt) : 0,
      online: false,
    });
  }
  return out.sort((a, b) => Number(b.online) - Number(a.online) || a.name.localeCompare(b.name));
}

/** 手动添加对端：向 IP 发探测信标，对方回单播后自动登记（跨网段/AP 隔离兜底） */
function addPeerByIp(ip: string, port = 45872): { sent: boolean; ip: string; port: number } {
  if (!discovery) throw new LftError('E_STATE', '发现服务未启动');
  if (!/^(\d{1,3}\.){3}\d{1,3}$/.test(ip) || ip.split('.').some((s) => Number(s) > 255)) {
    throw new LftError('E_BAD_ARGS', `IP 格式不合法：${ip}`);
  }
  discovery.probe(ip, port);
  return { sent: true, ip, port };
}

let mainWindow: BrowserWindow | null = null;

function createWindow(): void {
  const win = new BrowserWindow({
    width: 1120,
    height: 760,
    title: '密传 LFT',
    icon: path.join(here, '../renderer/icon.png'), // 窗口/任务栏图标（盾牌）
    webPreferences: {
      preload: path.join(here, '../preload/index.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
    },
  });
  mainWindow = win;
  win.on('closed', () => {
    if (mainWindow === win) mainWindow = null;
  });
  const rendererIndex = path.join(here, '../renderer/index.html');
  if (fs.existsSync(rendererIndex)) {
    void win.loadFile(rendererIndex);
  } else {
    void win.loadURL(
      'data:text/html;charset=utf-8,' +
        encodeURIComponent('<h1>密传 LFT</h1><p>渲染页面缺失（请先构建 UI）。</p>'),
    );
  }
}

/** 统一 IPC 错误形状：{ code, message, detail? } */
function toIpcError(err: unknown): { code: string; message: string; detail?: string } {
  if (err instanceof LftError) {
    return err.detail !== undefined
      ? { code: err.code, message: err.message, detail: err.detail }
      : { code: err.code, message: err.message };
  }
  return { code: 'E_INTERNAL', message: err instanceof Error ? err.message : String(err) };
}

function handle<T>(channel: string, fn: (...args: never[]) => T | Promise<T>): void {
  // ipcMain.handle 官方类型为 (event, ...args: any[]) => any；never[] 入参在双向协变检查下不可指派，
  // 此处经 any 桥接收敛（入参个数/形状由各 handle(...) 调用点与 preload 约定保证）。
  // 注意：第一个参数是 IpcMainInvokeEvent，必须剥离后再转发给业务函数。
  const bridged = async (_event: unknown, ...args: any[]): Promise<unknown> => {
    try {
      return { ok: true, data: await fn(...(args as never[])) };
    } catch (err) {
      return { ok: false, error: toIpcError(err) };
    }
  };
  ipcMain.handle(channel, bridged);
}

/** 便携版启动配置：exe 同目录 lft.cfg（一行=数据目录路径）。优先级：LFT_DATA_DIR > lft.cfg > userData */
function readLauncherCfg(): { dir: string; cfgPath: string } | null {
  try {
    const cfgPath = path.join(path.dirname(process.execPath), 'lft.cfg');
    if (!fs.existsSync(cfgPath)) return null;
    const t = fs.readFileSync(cfgPath, 'utf8').replace(/^\uFEFF/, '').trim();
    if (!t) return null;
    return { dir: t, cfgPath };
  } catch {
    return null;
  }
}

/** 数据目录来源说明（设置页展示） */
function dataDirSource(): 'env' | 'cfg' | 'default' {
  if (process.env['LFT_DATA_DIR']) return 'env';
  if (readLauncherCfg()) return 'cfg';
  return 'default';
}

app.whenReady().then(async () => {
  // 菜单失败不阻断启动（极端环境 Menu API 不可用时窗口仍可用）
  try { setupAppMenu(); } catch (e) { console.log('[menu] setup failed:', (e as Error).message); }
  // 数据目录优先级：LFT_DATA_DIR 环境变量 > exe 同目录 lft.cfg（便携版手动配置） > 默认 userData（%APPDATA%/<应用名>）
  const dataDir = process.env['LFT_DATA_DIR'] || readLauncherCfg()?.dir || app.getPath('userData');
  dataDirGlobal = dataDir;
  console.log('[main] dataDir =', dataDir);
  db = openDatabase(dataDir);
  ensureDefaultSettings(db);
  initAuditChain(db);
  const box = makeSecretBox();
  identity = ensureDeviceIdentity(db, box);
  cert = await ensureDeviceCert(box);
  claimManager = new ClaimManager(db);
  sender = new SendService({
    db,
    identity,
    dataDir,
    log: (m) => console.log('[send]', m),
    // 发送进度 → 渲染层（阶段：collect/encrypt/write/push；push 携带块级百分比）
    onProgress: (p: SendProgress) => {
      try { mainWindow?.webContents.send('send:progress', p); } catch { /* 窗口已关 */ }
    },
  });

  startNet();

  // —— 系统 ——
  handle('app:info', () => ({
    version: app.getVersion(),
    deviceId: identity.deviceId,
    deviceName: identity.deviceName,
    certFp: cert.spkiSha256,
    dataDir,
    listening: server?.isListening ?? false,
    listenPort: getSettingWithDefault<number>(db, 'net.listen_port'),
    localIps: localIps(),
  }));
  handle('dialog:openFiles', async () => {
    const r = mainWindow
      ? await dialog.showOpenDialog(mainWindow, { properties: ['openFile', 'multiSelections'] })
      : await dialog.showOpenDialog({ properties: ['openFile', 'multiSelections'] });
    return r.canceled ? [] : r.filePaths;
  });
  handle('dialog:openDir', async () => {
    const r = mainWindow
      ? await dialog.showOpenDialog(mainWindow, { properties: ['openDirectory'] })
      : await dialog.showOpenDialog({ properties: ['openDirectory'] });
    return r.canceled || r.filePaths.length === 0 ? null : r.filePaths[0];
  });

  // —— 账户（A 端注册：姓名/单位/账号/密码）——
  handle('accounts:list', () => listAccounts(db));
  handle('accounts:create', (input: { account: string; displayName: string; org: string; password: string }) => {
    const rec = createAccount(db, input);
    return { id: rec.id, account: rec.account, displayName: rec.displayName, org: rec.org, status: rec.status };
  });
  handle('accounts:unlock', (input: { account: string; password: string }) => {
    const u = unlockAccount(db, input.account, input.password);
    return { id: u.row.id, account: u.row.account, displayName: u.row.displayName, org: u.row.org };
  });
  handle('accounts:setStatus', (input: { id: string; status: 'active' | 'disabled' }) => {
    setAccountStatus(db, input.id, input.status);
    return true;
  });
  handle('accounts:changePassword', (input: { id: string; oldPassword: string; newPassword: string }) => {
    changeAccountPassword(db, input.id, input.oldPassword, input.newPassword);
    return true;
  });

  // —— 包记录 ——
  handle('packages:list', (q: { direction?: 'sent' | 'received'; limit?: number }) =>
    listPackages(db, q ?? {}),
  );
  handle('packages:files', (packageId: string) => listPackageFiles(db, packageId));
  handle('packages:ledger', (q: { direction?: 'sent' | 'received' | 'imported'; limit?: number; fileName?: string; person?: string }) =>
    listLedger(db, q ?? {}),
  );
  // 台账导出（CSV，带 BOM 便于 Excel 直开）：每文件一行或每包一行——选每包一行聚合
  handle('ledger:export', (input: { direction: 'sent' | 'received'; fileName?: string; person?: string; destFile: string }) => {
    const rows = listLedger(db, {
      direction: input.direction,
      limit: 1000,
      ...(input.fileName?.trim() ? { fileName: input.fileName } : {}),
      ...(input.person?.trim() ? { person: input.person } : {}),
    });
    const esc = (s: string): string => '"' + s.replace(/"/g, '""') + '"';
    const lines: string[] = [];
    lines.push(['时间', '方向', '发送者姓名', '发送者单位', '来源设备', '文件清单（名·大小字节）', '文件数', '合计字节', '接收账户（姓名/单位·留言·状态）', '状态', '包号'].map(esc).join(','));
    for (const r of rows) {
      lines.push(
        [
          r.createdAt,
          r.direction === 'sent' ? '发送' : '接收',
          r.senderName,
          r.senderOrg,
          r.senderDeviceName ?? '',
          r.files.map((f) => `${f.name}·${f.size}`).join('；'),
          String(r.files.length),
          String(r.totalBytes),
          r.recipients.map((x) => `${x.account}（${[x.displayName, x.org].filter(Boolean).join('/')}·留言:${x.note || '无'}·${x.state}）`).join('；'),
          r.jobState ?? '',
          r.packageId,
        ].map(esc).join(','),
      );
    }
    // \uFEFF BOM：Excel 识别 UTF-8
    fs.writeFileSync(input.destFile, '\uFEFF' + lines.join('\r\n'), 'utf8');
    appendAudit(db, {
      actor: 'local',
      event: 'log.exported',
      object: `ledger:${input.direction}`,
      detail: { dest: input.destFile, count: rows.length },
    });
    return { count: rows.length, destFile: input.destFile };
  });
  handle('packages:recipients', (packageId: string) => {
    const rows = db
      .prepare('SELECT account, display_name, org, state, updated_at FROM package_recipients WHERE package_id = ? ORDER BY account')
      .all(packageId) as Array<{ account: string; display_name: string; org: string; state: string; updated_at: string }>;
    return rows.map((r) => ({ account: r.account, displayName: r.display_name, org: r.org, state: r.state, updatedAt: r.updated_at }));
  });

  // —— 发送（A 端）——
  handle('send:collect', (paths: string[]) => collectPaths(paths));
  // 口令预检（用户需求 ⑥）：发送前逐账户校验，错误时提示修改；unlockAccount 为纯验证（恢复 MK 后立即丢弃）
  handle('send:verifyPasswords', (recipients: Array<{ account: string; password: string }>) => {
    const out: Array<{ account: string; ok: boolean; reason?: string }> = [];
    for (const r of recipients) {
      try {
        const u = unlockAccount(db, r.account, r.password);
        u.mk.fill(0); // 验证用 MK 立即清零
        out.push({ account: r.account, ok: true });
      } catch (e) {
        out.push({ account: r.account, ok: false, reason: e instanceof Error ? e.message : String(e) });
      }
    }
    return out;
  });
  handle('send:start', (input: StartSendInput): Promise<StartSendResult> => {
    if (!sender) throw new LftError('E_STATE', '发送服务未就绪');
    return sender.start(input);
  });
  handle('send:cancel', (peer: { host: string; port: number }) => {
    sender?.cancel(`${peer.host}:${peer.port}`);
    return true;
  });

  // —— 认领（B 端）——
  handle('claim:unlock', (input: { packagePath: string; account: string; password: string }): UnlockResult => {
    if (!claimManager) throw new LftError('E_STATE', '服务未就绪');
    return claimManager.unlock(input.packagePath, input.account, input.password);
  });
  handle('claim:manifest', (sessionId: string): ManifestObj => {
    if (!claimManager) throw new LftError('E_STATE', '服务未就绪');
    return claimManager.manifestOf(sessionId);
  });
  handle('claim:decrypt', (input: { sessionId: string; fileIds: string[]; destDir: string; conflict?: 'rename' | 'overwrite' | 'skip' }): ClaimedFile[] => {
    if (!claimManager) throw new LftError('E_STATE', '服务未就绪');
    return claimManager.decrypt(input.sessionId, {
      fileIds: input.fileIds,
      destDir: input.destDir,
      ...(input.conflict ? { conflict: input.conflict } : {}),
    });
  });
  handle('claim:lock', (sessionId: string) => {
    claimManager?.lock(sessionId);
    return true;
  });

  // —— 审计 ——
  handle('audit:query', (q: { limit?: number; eventPrefix?: string }) =>
    queryAudit(db, q ?? {}),
  );
  handle('audit:verify', () => verifyAuditChain(db));
  handle('audit:export', (destFile: string) => {
    const events = queryAudit(db, { limit: 100000 });
    fs.writeFileSync(destFile, JSON.stringify({ exported_at: new Date().toISOString(), events }, null, 2), 'utf8');
    appendAudit(db, { actor: 'local', event: 'log.exported', object: 'audit', detail: { dest: destFile, count: events.length } });
    return { count: events.length, destFile };
  });

  // —— 设置 / 对端 ——
  handle('settings:all', () => {
    const keys = [
      'net.listen_port', 'net.enable_mdns', 'net.allow_discover', 'net.rate_limit_bps',
      'store.inbox_dir', 'store.outbox_dir', 'store.min_free_bytes', 'store.conflict',
      'sec.autolock_sec', 'sec.log_mask_filename', 'app.role', 'app.language',
    ];
    const out: Record<string, unknown> = {};
    for (const k of keys) out[k] = getSetting(db, k) ?? getSettingWithDefault(db, k);
    return out;
  });
  handle('settings:set', (key: string, value: unknown) => {
    setSetting(db, key, value);
    appendAudit(db, { actor: 'local', event: 'settings.changed', object: key, detail: { value } });
    // 读回真实落库值（类型规范化），渲染端以读回值为准
    // 网络相关设置变更 → 重启监听/发现（概览页端口与状态即时反映，无需重启应用）
    if (key === 'net.listen_port' || key === 'net.enable_mdns' || key === 'net.allow_discover') {
      void restartNet();
    }
    return { key, value: getSetting(db, key) };
  });
  handle('peers:list', () => listPeers());
  handle('peers:add', (ip: string, port?: number) => addPeerByIp(ip, port));
  // 清空"最近可见"历史对端（撤销记录保留）
  handle('peers:clear', () => ({ cleared: clearKnownPeers(db) }));

  // —— 数据目录（便携版手动修改：写 exe 同目录 lft.cfg，重启生效）——
  handle('data:info', () => {
    const cfg = readLauncherCfg();
    return {
      dataDir,
      source: dataDirSource(),
      cfgPath: cfg?.cfgPath ?? path.join(path.dirname(process.execPath), 'lft.cfg'),
      canWriteCfg: true,
    };
  });
  handle('data:change', (newDir: string) => {    const dir = String(newDir || '').trim();
    if (!dir) throw new LftError('E_BAD_ARGS', '目录不能为空');
    if (path.resolve(dir) === path.resolve(dataDir)) {
      throw new LftError('E_BAD_ARGS', '新目录与当前目录相同');
    }
    // 校验：可创建且可写（写入探针文件后删除）
    let cfgPath: string;
    try {
      fs.mkdirSync(dir, { recursive: true });
      fs.accessSync(dir, fs.constants.W_OK);
      const probe = path.join(dir, `.lft-probe-${Date.now()}.tmp`);
      fs.writeFileSync(probe, 'ok');
      fs.unlinkSync(probe);
      cfgPath = path.join(path.dirname(process.execPath), 'lft.cfg');
      // exe 同目录不可写（如 Program Files）时报错，而不是重启后静默失效
      fs.accessSync(path.dirname(cfgPath), fs.constants.W_OK);
    } catch (e) {
      throw new LftError('E_BAD_ARGS', `目录不可用：${(e as Error).message}`);
    }
    fs.writeFileSync(cfgPath, dir + '\n', 'utf8');
    appendAudit(db, { actor: 'local', event: 'settings.changed', object: 'data.dir', detail: { from: dataDir, to: dir } });
    return { ok: true, cfgPath, dataDir: dir, needRestart: true };
  });
  handle('data:open', async () => {
    const err = await shell.openPath(dataDir);
    if (err) throw new LftError('E_STATE', `打开目录失败：${err}`);
    return true;
  });

  createWindow();
  console.log('[main] window created; fp =', cert.spkiSha256);
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('window-all-closed', () => {
  try { void discovery?.stop(); } catch { /* 忽略 */ }
  try { void server?.close(); } catch { /* 忽略 */ }
  claimManager?.dispose();
  try { db?.close(); } catch { /* 已关闭 */ }
  app.quit();
});

process.on('uncaughtException', (err) => {
  console.error('[main] uncaught:', err);
});
process.on('unhandledRejection', (reason) => {
  console.error('[main] unhandledRejection:', reason);
});

export type { SendItem };
