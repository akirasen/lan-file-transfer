import React, { useEffect, useRef, useState } from 'react';
import { lft, unwrap, fmtBytes, type AccountRow, type SendItem, type PeerInfo, type SendProgressEvent } from '../types.ts';

interface RecipientInput {
  account: string;
  password: string;
  note: string;
}

type PeerRow = PeerInfo & { online: boolean };

export function Send(): React.ReactElement {
  const [items, setItems] = useState<SendItem[]>([]);
  const [accounts, setAccounts] = useState<AccountRow[]>([]);
  const [peers, setPeers] = useState<PeerRow[]>([]);
  const [recipients, setRecipients] = useState<RecipientInput[]>([]);
  const [mode, setMode] = useState<'online' | 'offline'>('online');
  const [peerKey, setPeerKey] = useState('');
  const [sender, setSender] = useState<{ name: string; org: string }>({ name: '', org: '' });
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<string>('');
  const [err, setErr] = useState('');
  /** 发送进度（阶段 + 推送百分比），用户需求 ⑦ */
  const [progress, setProgress] = useState<SendProgressEvent | null>(null);
  const progressRef = useRef<SendProgressEvent | null>(null);

  useEffect(() => {
    const off = lft.onSendProgress((p) => {
      progressRef.current = p;
      setProgress(p);
    });
    return off;
  }, []);

  useEffect(() => {
    unwrap(lft.accountsList()).then((r) => {
      const rows = r as AccountRow[];
      setAccounts(rows);
      if (rows.length > 0) setSender({ name: rows[0]!.displayName, org: rows[0]!.org });
    }).catch((e) => setErr(e.message));
  }, []);
  useEffect(() => {
    const t = setInterval(() => { unwrap(lft.peersList()).then((ps) => setPeers(ps as PeerRow[])).catch(() => undefined); }, 3000);
    unwrap(lft.peersList()).then((ps) => setPeers(ps as PeerRow[])).catch(() => undefined);
    return () => clearInterval(t);
  }, []);

  const addFiles = async (): Promise<void> => {
    setErr('');
    try {
      const paths = await unwrap(lft.openFiles());
      if (paths.length === 0) return;
      const got = (await unwrap(lft.sendCollect(paths))) as SendItem[];
      setItems((prev) => {
        const seen = new Set(prev.map((p) => p.absPath));
        return [...prev, ...got.filter((g) => !seen.has(g.absPath))];
      });
    } catch (e) {
      setErr('添加文件失败：' + (e as Error).message);
    }
  };

  const toggleAccount = (a: AccountRow): void => {
    setRecipients((prev) => {
      const has = prev.some((p) => p.account === a.account);
      if (has) return prev.filter((p) => p.account !== a.account);
      return [...prev, { account: a.account, password: '', note: '' }];
    });
  };

  const send = async (): Promise<void> => {
    setErr(''); setResult(''); setProgress(null);
    if (items.length === 0) return setErr('请先选择要发送的文件');
    if (recipients.length === 0) return setErr('请至少选择一个接收账户');
    if (!sender.name.trim()) return setErr('请填写发送者姓名');
    for (const r of recipients) {
      if (r.password.length < 8) return setErr(`账户「${r.account}」的口令不少于 8 位`);
    }
    if (mode === 'online') {
      const p = peers.find((x) => x.deviceId === peerKey);
      if (!p) return setErr('在线模式请选择目标设备');
      if (!p.ip || !p.port) return setErr(`设备「${p.name}」缺少地址信息，请到概览页手动添加对端 IP`);
    }
    setBusy(true);
    try {
      // 口令预检（用户需求 ⑥）：先在本机账户库逐个验证，避免发出去对方解不开
      const checks = (await unwrap(lft.sendVerifyPasswords(recipients.map((r) => ({ account: r.account, password: r.password })))));
      const bad = checks.filter((c) => !c.ok);
      if (bad.length > 0) {
        setErr('口令校验未通过，请修改后重试：' + bad.map((b) => `「${b.account}」${b.reason ?? '口令不正确'}`).join('；'));
        return;
      }
      const input: Record<string, unknown> = {
        items,
        recipients: recipients.map((r) => ({ account: r.account, password: r.password, ...(r.note.trim() ? { note: r.note.trim() } : {}) })),
        senderName: sender.name.trim(),
        senderOrg: sender.org.trim(),
        mode,
      };
      if (mode === 'online') {
        const p = peers.find((x) => x.deviceId === peerKey)!;
        input.peer = { host: p.ip, port: p.port, spkiSha256: p.fp };
      }
      const res = (await unwrap(lft.sendStart(input))) as { packageId: string; packPath: string; totalBytes: number };
      setResult(
        mode === 'online'
          ? `已加密推送完成：包 ${res.packageId}（${fmtBytes(res.totalBytes)}），对方需用对应账户口令解锁认领。`
          : `离线包已导出：${res.packPath}（${fmtBytes(res.totalBytes)}）。请通过任意途径把该文件交给对方。`,
      );
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setBusy(false);
      progressRef.current = null;
    }
  };

  /** 删除单个已选文件（用户需求 ①） */
  const removeItem = (absPath: string): void => {
    setItems((prev) => prev.filter((x) => x.absPath !== absPath));
  };

  const STAGE_LABEL: Record<SendProgressEvent['stage'], string> = {
    collect: '正在收集文件…',
    encrypt: '正在加密打包（按账户分别加密清单与文件）…',
    write: '正在写出加密包…',
    push: '正在推送到目标设备…',
    done: '完成',
  };
  const pushPct = progress?.stage === 'push' && progress.chunkTotal
    ? Math.floor(((progress.chunksDone ?? 0) / progress.chunkTotal) * 100)
    : null;

  return (
    <div>
      {err && <div className="msg err">{err}</div>}
      {result && <div className="msg ok">{result}</div>}
      <div className="panel">
        <h3>1 · 选择文件</h3>
        <div className="row">
          <button className="btn ghost" onClick={() => void addFiles()}>添加文件…</button>
          {items.length > 0 && <button className="btn ghost" onClick={() => setItems([])}>清空</button>}
          <span className="muted">{items.length} 个文件，共 {fmtBytes(items.reduce((s, i) => s + i.size, 0))}。文件名仅进入各账户加密清单，包头不落任何明文信息。</span>
        </div>
        {items.length > 0 && (
          <div className="filelist">
            <table className="tbl">
              <thead><tr><th>文件</th><th>包内路径</th><th className="ta-r">大小</th><th className="ta-r">操作</th></tr></thead>
              <tbody>
                {items.map((i) => (
                  <tr key={i.absPath}>
                    <td>{i.name}</td>
                    <td className="muted mono">{i.relPath}</td>
                    <td>{fmtBytes(i.size)}</td>
                    <td className="ta-r">
                      <button className="btn ghost" onClick={() => removeItem(i.absPath)} disabled={busy}>删除</button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
      <div className="panel">
        <h3>2 · 选择接收账户并输入其口令</h3>
        <span className="muted">不同账户解锁后看到各自的文件清单（可单独留言）。口令错误 5 次将锁定 15 分钟。</span>
        {accounts.length === 0 ? (
          <p className="muted">本机暂无账户，请先到「账户」页注册。</p>
        ) : (
          <table className="tbl">
            <thead><tr><th>选用</th><th>账户</th><th>姓名/单位</th><th>该账户口令</th><th>留言（可选）</th></tr></thead>
            <tbody>
              {accounts.filter((a) => a.status === 'active').map((a) => {
                const sel = recipients.find((r) => r.account === a.account);
                return (
                  <tr key={a.id}>
                    <td><input type="checkbox" checked={!!sel} onChange={() => toggleAccount(a)} /></td>
                    <td>{a.account}</td>
                    <td>{a.displayName} / {a.org}</td>
                    <td>
                      {sel && (
                        <input type="password" style={{ width: 180 }} value={sel.password}
                          onChange={(e) => setRecipients((prev) => prev.map((p) => (p.account === a.account ? { ...p, password: e.target.value } : p)))} />
                      )}
                    </td>
                    <td>
                      {sel && (
                        <input style={{ width: 260 }} value={sel.note} placeholder="仅该账户可见"
                          onChange={(e) => setRecipients((prev) => prev.map((p) => (p.account === a.account ? { ...p, note: e.target.value } : p)))} />
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        )}
      </div>
      <div className="panel">
        <h3>3 · 发送方式</h3>
        <div className="row">
          <label className="field">方式
            <select value={mode} onChange={(e) => setMode(e.target.value as 'online' | 'offline')}>
              <option value="online">在线推送（局域网直传）</option>
              <option value="offline">离线导出（导出加密包文件）</option>
            </select>
          </label>
          {mode === 'online' && (
            <label className="field">目标设备
              <select value={peerKey} onChange={(e) => setPeerKey(e.target.value)}>
                <option value="">— 选择目标设备 —</option>
                {peers.map((p) => (
                  <option key={p.deviceId} value={p.deviceId}>
                    {p.online ? '' : '（最近可见）'}{p.name}（{p.ip}:{p.port}，指纹 {p.fp.slice(0, 8)}…）
                  </option>
                ))}
              </select>
            </label>
          )}
        </div>
        <div className="row" style={{ marginTop: 10 }}>
          <label className="field">发送者姓名<input value={sender.name} onChange={(e) => setSender({ ...sender, name: e.target.value })} /></label>
          <label className="field">发送者单位<input value={sender.org} onChange={(e) => setSender({ ...sender, org: e.target.value })} /></label>
        </div>
        <div className="row end" style={{ marginTop: 12 }}>
          <button className="btn" disabled={busy} onClick={() => void send()}>{busy ? '处理中…' : '加密并发送'}</button>
        </div>
        {busy && progress && progress.stage !== 'done' && (
          <div style={{ marginTop: 10 }}>
            <div style={{ fontSize: 13 }}>
              {STAGE_LABEL[progress.stage]}
              {progress.stage === 'push' && progress.host ? `（${progress.host}:${progress.port}）` : ''}
              {pushPct !== null ? ` — ${pushPct}%（${fmtBytes(progress.bytesDone ?? 0)} / ${fmtBytes(progress.totalBytes ?? 0)}）` : ''}
            </div>
            {pushPct !== null && (
              <div style={{ height: 8, background: '#e2e8f0', borderRadius: 4, marginTop: 4, overflow: 'hidden' }}>
                <div style={{ width: `${pushPct}%`, height: '100%', background: 'var(--accent, #2456a6)', transition: 'width .3s' }} />
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
