import React, { useEffect, useState } from 'react';
import { lft, unwrap, fmtBytes, fmtTime, type PackageRecord, type UnlockResult, type ManifestFile, type ClaimedFile } from '../types.ts';

export function Receive(): React.ReactElement {
  const [rows, setRows] = useState<PackageRecord[]>([]);
  const [msg, setMsg] = useState<{ kind: 'ok' | 'err'; text: string } | null>(null);
  const [claim, setClaim] = useState<{ package: PackageRecord; account: string; password: string } | null>(null);
  const [session, setSession] = useState<UnlockResult | null>(null);
  const [manifest, setManifest] = useState<ManifestFile[]>([]);
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [destDir, setDestDir] = useState('');
  const [conflict, setConflict] = useState<'rename' | 'overwrite' | 'skip'>('rename');
  const [busy, setBusy] = useState(false);
  const [results, setResults] = useState<ClaimedFile[] | null>(null);

  const reload = (): void => {
    unwrap(lft.packagesList({ direction: 'received' }))
      .then((r) => {
        const all = r as PackageRecord[];
        setRows([...all, ...(all.length === 0 ? [] : [])]);
      })
      .catch((e) => setMsg({ kind: 'err', text: e.message }));
  };
  useEffect(reload, []);

  const doUnlock = async (): Promise<void> => {
    if (!claim) return;
    setMsg(null); setSession(null); setManifest([]); setResults(null);
    setBusy(true);
    try {
      const u = (await unwrap(lft.claimUnlock({ packagePath: claim.package.filePath, account: claim.account, password: claim.password }))) as UnlockResult;
      setSession(u);
      const m = (await unwrap(lft.claimManifest(u.sessionId))) as { items: ManifestFile[] };
      setManifest(m.items);
      setPicked(new Set(m.items.map((i) => i.file_id)));
    } catch (e) {
      setMsg({ kind: 'err', text: (e as Error).message });
    } finally {
      setBusy(false);
    }
  };

  const doDecrypt = async (): Promise<void> => {
    if (!session) return;
    if (!destDir) return setMsg({ kind: 'err', text: '请先选择保存目录' });
    if (picked.size === 0) return setMsg({ kind: 'err', text: '请至少勾选一个文件' });
    setBusy(true);
    try {
      const r = (await unwrap(lft.claimDecrypt({ sessionId: session.sessionId, fileIds: [...picked], destDir, conflict }))) as ClaimedFile[];
      setResults(r);
      setMsg({ kind: 'ok', text: `解密完成：${r.filter((x) => x.verified).length}/${r.length} 个文件校验通过` });
    } catch (e) {
      setMsg({ kind: 'err', text: (e as Error).message });
    } finally {
      setBusy(false);
    }
  };

  const pickDir = async (): Promise<void> => {
    try {
      const d = await unwrap(lft.openDir());
      if (d) setDestDir(d);
    } catch (e) {
      setMsg({ kind: 'err', text: '选择目录失败：' + (e as Error).message });
    }
  };

  const importPack = async (): Promise<void> => {
    // 离线包：直接从磁盘选择 .lftpack 认领
    try {
      const paths = await unwrap(lft.openFiles());
      if (paths.length === 0) return;
      setClaim({ package: { filePath: paths[0]!, id: '(离线包)', direction: 'imported', headerDigest: '', senderDeviceId: null, senderDeviceName: null, recipientCount: 0, fileCount: 0, totalBytes: 0, contentState: 'ready', createdAt: '' }, account: '', password: '' });
    } catch (e) {
      setMsg({ kind: 'err', text: '导入离线包失败：' + (e as Error).message });
    }
  };

  return (
    <div>
      {msg && <div className={`msg ${msg.kind}`}>{msg.text}</div>}
      <div className="panel">
        <h3>收到的加密包</h3>
        <div className="row" style={{ marginBottom: 8 }}>
          <button className="btn ghost" onClick={() => void importPack()}>导入离线包（.lftpack）…</button>
          <button className="btn ghost" onClick={reload}>刷新</button>
          <span className="muted">在线接收的包自动出现在列表；离线包请手动导入。</span>
        </div>
        {rows.length === 0 ? (
          <span className="muted">暂无收到的包。</span>
        ) : (
          <table className="tbl">
            <thead><tr><th>时间</th><th>来源设备</th><th>文件数</th><th>包大小</th><th>状态</th><th>操作</th></tr></thead>
            <tbody>
              {rows.map((p) => (
                <tr key={p.id}>
                  <td>{fmtTime(p.createdAt)}</td>
                  <td>{p.senderDeviceName ?? '(离线包)'}<div className="muted mono">{p.senderDeviceId?.slice(0, 16) ?? ''}</div></td>
                  <td>{p.fileCount}</td>
                  <td>{fmtBytes(p.totalBytes)}</td>
                  <td><span className="badge ok">{p.contentState === 'ready' ? '完整' : '内容待补'}</span></td>
                  <td><button className="btn ghost" onClick={() => { setClaim({ package: p, account: '', password: '' }); setSession(null); setManifest([]); setResults(null); }}>解锁认领…</button></td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>

      {claim && (
        <div className="panel">
          <h3>解锁：{claim.package.id === '(离线包)' ? '离线包' : claim.package.senderDeviceName}</h3>
          <span className="muted">输入发送方为该账户设置的口令。会话空闲 10 分钟自动锁定。</span>
          <div className="row" style={{ marginTop: 8 }}>
            <label className="field">账户<input value={claim.account} onChange={(e) => setClaim({ ...claim, account: e.target.value })} placeholder="发送方指定的账户名" /></label>
            <label className="field">口令<input type="password" value={claim.password} onChange={(e) => setClaim({ ...claim, password: e.target.value })} /></label>
            <button className="btn" disabled={busy} onClick={() => void doUnlock()}>{busy ? '验证中…' : '解锁'}</button>
            {session && <button className="btn ghost" onClick={() => { void unwrap(lft.claimLock(session.sessionId)); setSession(null); setManifest([]); }}>立即锁定</button>}
          </div>
        </div>
      )}

      {session && (
        <div className="panel">
          <h3>文件清单（{session.sender.name || '发送方'} · {session.sender.org || '—'}）</h3>
          {session.note && <div className="msg ok">发送方留言：{session.note}</div>}
          <table className="tbl">
            <thead><tr><th>选取</th><th>文件</th><th>路径</th><th>大小</th><th>修改时间</th></tr></thead>
            <tbody>
              {manifest.map((f) => (
                <tr key={f.file_id}>
                  <td><input type="checkbox" checked={picked.has(f.file_id)} onChange={() => setPicked((prev) => { const n = new Set(prev); if (n.has(f.file_id)) n.delete(f.file_id); else n.add(f.file_id); return n; })} /></td>
                  <td>{f.name}</td>
                  <td className="muted mono">{f.rel_path}</td>
                  <td>{fmtBytes(f.size)}</td>
                  <td>{fmtTime(f.mtime)}</td>
                </tr>
              ))}
            </tbody>
          </table>
          <div className="row" style={{ marginTop: 10 }}>
            <label className="field">保存目录<input className="mono" value={destDir} onChange={(e) => setDestDir(e.target.value)} placeholder="选择或输入目录" /></label>
            <button className="btn ghost" onClick={() => void pickDir()}>选择…</button>
            <label className="field">重名策略
              <select value={conflict} onChange={(e) => setConflict(e.target.value as 'rename' | 'overwrite' | 'skip')}>
                <option value="rename">自动改名</option>
                <option value="overwrite">覆盖</option>
                <option value="skip">跳过</option>
              </select>
            </label>
            <button className="btn" disabled={busy} onClick={() => void doDecrypt()}>{busy ? '解密中…' : '解密保存所选'}</button>
          </div>
          {results && (
            <div className="filelist" style={{ marginTop: 10 }}>
              <table className="tbl">
                <thead><tr><th>文件</th><th>结果</th><th>校验</th><th>落盘位置</th></tr></thead>
                <tbody>
                  {results.map((r) => (
                    <tr key={r.fileId}>
                      <td>{r.name}</td>
                      <td>{r.destPath ? '已保存' : r.error ?? '已跳过'}</td>
                      <td><span className={`badge ${r.verified ? 'ok' : 'err'}`}>{r.verified ? 'BLAKE3 一致' : '校验失败'}</span></td>
                      <td className="mono">{r.destPath ?? '—'}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
