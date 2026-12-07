import React, { useEffect, useState } from 'react';
import { lft, unwrap, fmtTime, fmtBytes, type AuditEvent, type LedgerEntry } from '../types.ts';

const JOB_STATE_LABEL: Record<string, string> = {
  DRAFT: '草稿',
  CONNECTING: '连接中',
  STREAMING: '传输中',
  PAUSED: '已暂停',
  VERIFYING: '校验中',
  DONE: '已完成',
  FAILED: '失败',
  CORRUPT: '校验不符',
  CANCELLED: '已取消',
};

const RECIPIENT_STATE_LABEL: Record<string, string> = {
  pending: '待认领',
  claimed: '已解锁',
  completed: '已解密',
  failed: '解密失败',
};

function fmtSize(n: number): string {
  return `${fmtBytes(n)}（${n.toLocaleString('zh-CN')} 字节）`;
}

/** 收发台账：姓名/单位/时间/文件清单（名+大小）/留言（用户审计需求）；支持文件名/姓名单位筛选与 CSV 导出 */
function LedgerTable({ direction, reloadKey }: { direction: 'sent' | 'received'; reloadKey: number }): React.ReactElement {
  const [rows, setRows] = useState<LedgerEntry[]>([]);
  const [err, setErr] = useState('');
  const [expanded, setExpanded] = useState<string | null>(null);
  /** 筛选草稿（用户需求 ⑤）：文件名包含 / 姓名·单位·账户包含 */
  const [fileName, setFileName] = useState('');
  const [person, setPerson] = useState('');
  const [applied, setApplied] = useState<{ fileName: string; person: string }>({ fileName: '', person: '' });

  const load = (f: { fileName: string; person: string }): void => {
    unwrap(lft.packagesLedger({
      direction,
      limit: 500,
      ...(f.fileName.trim() ? { fileName: f.fileName.trim() } : {}),
      ...(f.person.trim() ? { person: f.person.trim() } : {}),
    }))
      .then((r) => {
        setRows(r as LedgerEntry[]);
        setErr('');
      })
      .catch((e) => setErr(e.message));
  };
  useEffect(() => { load(applied); }, [direction, reloadKey, applied]);

  const doExport = async (): Promise<void> => {
    setErr('');
    try {
      const dest = await unwrap(lft.openDir());
      if (!dest) return;
      const file = dest.replace(/[\\/]+$/, '') + `\\lft-ledger-${direction}-${Date.now()}.csv`;
      const r = await unwrap(lft.ledgerExport({
        direction,
        ...(applied.fileName.trim() ? { fileName: applied.fileName.trim() } : {}),
        ...(applied.person.trim() ? { person: applied.person.trim() } : {}),
        destFile: file,
      }));
      alert(`已导出 ${r.count} 条到 ${r.destFile}（CSV，Excel 可直接打开）`);
    } catch (e) {
      setErr((e as Error).message);
    }
  };

  return (
    <div className="panel">
      <div className="row" style={{ justifyContent: 'space-between', alignItems: 'baseline' }}>
        <h3 style={{ margin: 0 }}>{direction === 'sent' ? '发送台账' : '接收台账'}</h3>
        <button className="btn ghost" onClick={() => void doExport()} disabled={rows.length === 0}>导出 CSV…</button>
      </div>
      <div className="row" style={{ marginTop: 6 }}>
        <input
          placeholder="按文件名筛选（包含即命中）"
          value={fileName}
          style={{ width: 220 }}
          onChange={(e) => setFileName(e.target.value)}
          onKeyDown={(e) => { if (e.key === 'Enter') setApplied({ fileName, person }); }}
        />
        <input
          placeholder="按姓名 / 单位 / 账户筛选"
          value={person}
          style={{ width: 220 }}
          onChange={(e) => setPerson(e.target.value)}
          onKeyDown={(e) => { if (e.key === 'Enter') setApplied({ fileName, person }); }}
        />
        <button className="btn ghost" onClick={() => setApplied({ fileName, person })}>筛选</button>
        {(applied.fileName || applied.person) && (
          <button className="btn ghost" onClick={() => { setFileName(''); setPerson(''); setApplied({ fileName: '', person: '' }); }}>清除筛选</button>
        )}
        <span className="muted">{rows.length} 条记录</span>
      </div>
      {err && <div className="msg err">{err}</div>}
      {rows.length === 0 ? (
        <span className="muted">暂无{direction === 'sent' ? '发送' : '接收'}记录。</span>
      ) : (
        <table className="tbl">
          <thead>
            <tr>
              <th>时间</th>
              <th>姓名 / 单位</th>
              <th>文件（名称 · 大小）</th>
              <th>接收账户与留言</th>
              <th>状态</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => (
              <React.Fragment key={r.packageId}>
                <tr onClick={() => setExpanded(expanded === r.packageId ? null : r.packageId)} style={{ cursor: 'pointer' }}>
                  <td>{fmtTime(r.createdAt)}</td>
                  <td>
                    {r.senderName || <span className="muted">（未记录）</span>}
                    <br />
                    <span className="muted">{r.senderOrg || '—'}</span>
                  </td>
                  <td>
                    {r.files.length === 0 ? (
                      <span className="muted">（认领后补记）</span>
                    ) : (
                      r.files.map((f, i) => (
                        <div key={i} style={{ whiteSpace: 'nowrap' }}>
                          {f.name} <span className="muted">· {fmtBytes(f.size)}</span>
                        </div>
                      ))
                    )}
                    <div className="muted">合计 {fmtBytes(r.totalBytes)}</div>
                  </td>
                  <td>
                    {r.recipients.length === 0 ? (
                      <span className="muted">{direction === 'sent' ? '—' : '（认领后可见）'}</span>
                    ) : (
                      r.recipients.map((x, i) => (
                        <div key={i} style={{ whiteSpace: 'nowrap' }}>
                          {x.account}
                          {x.displayName ? `（${x.displayName}${x.org ? '/' + x.org : ''}）` : ''}
                          {x.note ? <span className="muted"> 留言：{x.note}</span> : null}
                        </div>
                      ))
                    )}
                  </td>
                  <td>
                    <span className="badge muted">{r.jobState ? (JOB_STATE_LABEL[r.jobState] ?? r.jobState) : direction === 'sent' ? '已打包' : '已收包'}</span>
                  </td>
                </tr>
                {expanded === r.packageId && (
                  <tr>
                    <td />
                    <td colSpan={4} style={{ background: '#f8fafc' }}>
                      <div className="mono" style={{ fontSize: 12, wordBreak: 'break-all' }}>包号：{r.packageId}</div>
                      <div className="mono" style={{ fontSize: 12, wordBreak: 'break-all' }}>包文件：{r.filePath}</div>
                      {r.recipients.length > 0 && (
                        <table className="tbl" style={{ marginTop: 6 }}>
                          <thead><tr><th>账户</th><th>姓名/单位</th><th>留言</th><th>认领状态</th></tr></thead>
                          <tbody>
                            {r.recipients.map((x, i) => (
                              <tr key={i}>
                                <td>{x.account}</td>
                                <td>{[x.displayName, x.org].filter(Boolean).join(' / ') || '—'}</td>
                                <td>{x.note || '—'}</td>
                                <td>{RECIPIENT_STATE_LABEL[x.state] ?? x.state}</td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      )}
                      <div className="muted" style={{ marginTop: 4 }}>文件 {r.files.length} 个 · 合计 {fmtSize(r.totalBytes)} · 点行收起</div>
                    </td>
                  </tr>
                )}
              </React.Fragment>
            ))}
          </tbody>
        </table>
      )}
    </div>
  );
}

export function Logs(): React.ReactElement {
  const [rows, setRows] = useState<AuditEvent[]>([]);
  const [prefix, setPrefix] = useState('');
  const [limit, setLimit] = useState(200);
  const [verify, setVerify] = useState<{ ok: true; count: number; headHash: string } | null>(null);
  const [err, setErr] = useState('');
  const [expanded, setExpanded] = useState<number | null>(null);
  const [ledgerReload, setLedgerReload] = useState(0);

  const reload = (): void => {
    unwrap(lft.auditQuery({ limit, ...(prefix.trim() ? { eventPrefix: prefix.trim() } : {}) }))
      .then((r) => setRows(r as AuditEvent[]))
      .catch((e) => setErr(e.message));
  };
  useEffect(reload, []);

  const doVerify = async (): Promise<void> => {
    setErr('');
    try {
      setVerify((await unwrap(lft.auditVerify())) as { ok: true; count: number; headHash: string });
    } catch (e) {
      setErr((e as Error).message);
    }
  };

  const doExport = async (): Promise<void> => {
    setErr('');
    try {
      const dest = await unwrap(lft.openDir());
      if (!dest) return;
      const file = dest.replace(/[\\/]+$/, '') + `\\lft-audit-${Date.now()}.json`;
      const r = (await unwrap(lft.auditExport(file))) as { count: number; destFile: string };
      setVerify(null);
      alert(`已导出 ${r.count} 条到 ${r.destFile}`);
      reload();
    } catch (e) {
      setErr((e as Error).message);
    }
  };

  return (
    <div>
      {err && <div className="msg err">{err}</div>}
      <LedgerTable direction="sent" reloadKey={ledgerReload} />
      <LedgerTable direction="received" reloadKey={ledgerReload} />
      <div className="panel">
        <h3>原始审计事件链</h3>
        <div className="row">
          <label className="field">事件前缀<input value={prefix} onChange={(e) => setPrefix(e.target.value)} placeholder="如 claim. / transfer." /></label>
          <label className="field">条数<input type="number" value={limit} min={1} max={10000} onChange={(e) => setLimit(Number(e.target.value) || 200)} /></label>
          <button className="btn ghost" onClick={reload}>查询</button>
          <button className="btn ghost" onClick={() => void doVerify()}>校验完整性（哈希链）</button>
          <button className="btn ghost" onClick={() => void doExport()}>导出 JSON…</button>
          <button className="btn ghost" onClick={() => { reload(); setLedgerReload((n) => n + 1); }}>全部刷新</button>
        </div>
        {verify && (
          <div className={`msg ${verify.ok ? 'ok' : 'err'}`}>
            链校验通过：共 {verify.count} 条，链头 {verify.headHash.slice(0, 24)}…
          </div>
        )}
      </div>
      <div className="panel">
        {rows.length === 0 ? (
          <span className="muted">暂无日志。</span>
        ) : (
          <table className="tbl">
            <thead><tr><th>#</th><th>时间</th><th>事件</th><th>操作者</th><th>对象</th></tr></thead>
            <tbody>
              {rows.map((e) => (
                <React.Fragment key={e.seq}>
                  <tr onClick={() => setExpanded(expanded === e.seq ? null : e.seq)} style={{ cursor: 'pointer' }}>
                    <td>{e.seq}</td>
                    <td>{fmtTime(e.ts)}</td>
                    <td><span className="badge muted">{e.event}</span></td>
                    <td>{e.actor}</td>
                    <td className="mono">{e.object.length > 24 ? e.object.slice(0, 24) + '…' : e.object}</td>
                  </tr>
                  {expanded === e.seq && (
                    <tr>
                      <td />
                      <td colSpan={4} className="mono" style={{ whiteSpace: 'pre-wrap', background: '#f8fafc' }}>
                        {JSON.stringify(e.detail, null, 2)}
                      </td>
                    </tr>
                  )}
                </React.Fragment>
              ))}
            </tbody>
          </table>
        )}
      </div>
    </div>
  );
}
