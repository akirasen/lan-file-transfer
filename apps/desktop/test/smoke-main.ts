/**
 * 主进程初始化链冒烟（ELECTRON_RUN_AS_NODE + electron 桩）：
 * 加载 src/main/index.ts 顶层逻辑 → 等待网络服务起来 → 校验落盘证据 → 退出。
 * 运行：node run-tests.mjs 之外单独由 scripts/smoke.ps1 执行（esbuild alias electron=stub）。
 */
import fs from 'node:fs';
import path from 'node:path';

const dataDir = path.join(process.cwd(), '.tmp-smoke');
fs.rmSync(dataDir, { recursive: true, force: true });
fs.mkdirSync(dataDir, { recursive: true });
process.env['LFT_DATA_DIR'] = dataDir;

// 延迟 1s 再加载，确保 LFT_DATA_DIR 已生效（index.ts 在 whenReady 后读取）
setTimeout(() => {
  void import('../src/main/index.ts');
}, 1000);

setTimeout(() => {
  void (async (): Promise<void> => {
    let failed = 0;
    const check = (name: string, ok: boolean): void => {
    console.log((ok ? '[smoke] OK  ' : '[smoke] FAIL') + ' ' + name);
    if (!ok) failed++;
  };
  check('lft.db 落盘', fs.existsSync(path.join(dataDir, 'lft.db')));
  check('inbox 目录', fs.existsSync(path.join(dataDir, 'inbox')));
  const db = require('better-sqlite3')(path.join(dataDir, 'lft.db'));
  const dev = db.prepare('SELECT device_id, device_name FROM device_identity').all();
  check('device_identity 1 行', dev.length === 1);
  const certRow = db.prepare("SELECT value FROM meta WHERE key = 'device.cert'").get();
  check('TLS 证书持久化', certRow !== undefined);
  if (certRow !== undefined) {
    const parsed = JSON.parse(certRow.value);
    check('证书指纹 64hex', /^[0-9a-f]{64}$/.test(parsed.spkiSha256));
  }
  const audits = db.prepare('SELECT seq, event FROM audit_events ORDER BY seq').all();
  check('审计链 ≥2 条（device.created ×2）', audits.length >= 2 && audits.every((a: { event: string }) => a.event === 'device.created'));
  const settingKeys = (db.prepare('SELECT key FROM settings').all() as Array<{ key: string }>).map((r) => r.key);
  const defaults = [
    'net.listen_port', 'net.enable_mdns', 'net.allow_discover', 'net.rate_limit_bps',
    'store.inbox_dir', 'store.outbox_dir', 'store.min_free_bytes', 'store.conflict',
    'sec.autolock_sec', 'sec.log_mask_filename', 'app.role', 'app.language',
  ];
  check('settings 默认 12 键齐备', defaults.every((k) => settingKeys.includes(k)));
  // IPC 桥接实调：模拟 renderer invoke（首参为 event，其后为业务参数），验证 handle() 正确剥离 event
  const stubMod = require('./electron-stub.cjs') as { __smokeHandlers: Map<string, (...a: unknown[]) => Promise<{ ok: boolean; data?: unknown; error?: { code: string; message: string } }>> };
  const call = async (ch: string, ...args: unknown[]): Promise<{ ok: boolean; data?: unknown; error?: { code: string; message: string } }> => {
    const fn = stubMod.__smokeHandlers.get(ch);
    if (!fn) return { ok: false, error: { code: 'E_STATE', message: 'channel 未注册: ' + ch } };
    return await fn({ sender: { id: 1 }, frameId: 1 }, ...args);
  };
  const created = await call('accounts:create', { account: 'smoke01', displayName: '冒烟', org: 'LFT', password: 'smoke-pass-01' });
  check('IPC accounts:create 实调成功（event 已剥离）', created.ok && (created.data as { account?: string } | undefined)?.account === 'smoke01');
  const listed = await call('accounts:list');
  check('IPC accounts:list 实调含冒烟账户', listed.ok && (listed.data as Array<{ account: string }> | undefined)?.some((a) => a.account === 'smoke01') === true);
  const pkgList = await call('packages:list', {});
  check('IPC packages:list 实调（空列表）', pkgList.ok && Array.isArray(pkgList.data));
  const settingsSet = await call('settings:set', 'app.language', 'en');
  check('IPC settings:set 双参实调', settingsSet.ok);
  const auditQuery = await call('audit:query', { limit: 50 });
  check('IPC audit:query 实调', auditQuery.ok && Array.isArray(auditQuery.data));
    db.close();
    console.log(failed === 0 ? '[smoke] SMOKE-OK' : '[smoke] SMOKE-FAILED failures=' + failed);
    process.exit(failed === 0 ? 0 : 1);
  })().catch((e) => {
    console.log('[smoke] SMOKE-FAILED 异常:', (e as Error).message);
    process.exit(1);
  });
}, 6000);

// 兜底退出（discovery 定时器保活）
setTimeout(() => {
  console.log('[smoke] SMOKE-FAILED timeout');
  process.exit(1);
}, 15000);
