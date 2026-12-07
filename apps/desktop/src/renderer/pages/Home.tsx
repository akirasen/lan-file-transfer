import React, { useEffect, useState } from 'react';
import { lft, unwrap, fmtTime, type PeerInfo } from '../types.ts';

type PeerRow = PeerInfo & { online: boolean };

export function Home(): React.ReactElement {
  const [info, setInfo] = useState<{ version: string; deviceId: string; deviceName: string; certFp: string; dataDir: string; listening: boolean; listenPort: number; localIps: string[] } | null>(null);
  const [peers, setPeers] = useState<PeerRow[]>([]);
  const [err, setErr] = useState('');
  const [manualIp, setManualIp] = useState('');
  const [manualMsg, setManualMsg] = useState<{ kind: 'ok' | 'err'; text: string } | null>(null);

  useEffect(() => {
    unwrap(lft.info()).then(setInfo).catch((e) => setErr(String(e.message)));
  }, []);
  useEffect(() => {
    const t = setInterval(() => {
      unwrap(lft.peersList()).then((ps) => setPeers(ps as PeerRow[])).catch(() => undefined);
    }, 2000);
    unwrap(lft.peersList()).then((ps) => setPeers(ps as PeerRow[])).catch(() => undefined);
    return () => clearInterval(t);
  }, []);

  const clearOffline = async (): Promise<void> => {
    const offCount = peers.filter((p) => !p.online).length;
    if (offCount === 0) return;
    if (!window.confirm(`确定清空 ${offCount} 条离线（最近可见）对端记录？在线设备不受影响。`)) return;
    try {
      const r = await unwrap(lft.peersClear());
      setManualMsg({ kind: 'ok', text: `已清空 ${r.cleared} 条历史对端记录。` });
    } catch (e) {
      setManualMsg({ kind: 'err', text: (e as Error).message });
    }
  };

  const addManual = async (): Promise<void> => {
    if (!manualIp.trim()) return;
    try {
      const r = await unwrap(lft.peersAdd(manualIp.trim(), 45872));
      setManualMsg({ kind: 'ok', text: `已向 ${r.ip}:${r.port} 发送探测。若对方在线，几秒内会出现在列表中。` });
      setManualIp('');
    } catch (e) {
      setManualMsg({ kind: 'err', text: (e as Error).message });
    }
  };

  return (
    <div>
      {err && <div className="msg err">{err}</div>}
      <div className="panel">
        <h3>本机设备</h3>
        {info ? (
          <>
            <div className="kv">
              <span className="k">设备名</span><span>{info.deviceName}</span>
              <span className="k">应用版本</span><span>{info.version}</span>
              <span className="k">本机 IP</span>
              <span className="mono">
                {info.localIps.length > 0 ? info.localIps.join('，') : '（未检测到局域网地址）'}
              </span>
              <span className="k">设备 ID</span><span className="mono">{info.deviceId}</span>
              <span className="k">TLS 指纹</span><span className="mono">{info.certFp}</span>
              <span className="k">接收服务</span>
              <span className={info.listening ? 'ok' : 'err'}>
                {info.listening ? `监听中（TCP ${info.listenPort}）` : '未监听'}
              </span>
              <span className="k">数据目录</span><span className="mono">{info.dataDir}</span>
            </div>
            {info.listening && (
              <div style={{ fontSize: 12, color: 'var(--muted, #889)', marginTop: 6 }}>
                其他电脑连不上本机时（对方提示“连接超时”），多为防火墙拦截入站——应用启动时已尝试自动放行
                TCP 45871 / UDP 45872 端口；若仍不通，请在“控制面板 → 防火墙 → 允许应用”勾选“密传 LFT”。
              </div>
            )}
          </>
        ) : (
          <span className="muted">加载中…</span>
        )}
      </div>
      <div className="panel">
        <div className="row" style={{ justifyContent: 'space-between', alignItems: 'baseline' }}>
          <h3 style={{ margin: 0 }}>局域网对端（发现服务）</h3>
          {peers.some((p) => !p.online) && (
            <button className="btn ghost" onClick={() => void clearOffline()}>清空离线记录</button>
          )}
        </div>
        {peers.length === 0 ? (
          <span className="muted">尚未发现对端设备。对方需打开密传 LFT 并启用发现。</span>
        ) : (
          <table className="tbl">
            <thead>
              <tr><th>状态</th><th>设备名</th><th>地址</th><th>设备 ID</th><th>指纹前缀</th><th>最近可见</th></tr>
            </thead>
            <tbody>
              {peers.map((p) => (
                <tr key={p.deviceId}>
                  <td>{p.online ? <span className="ok">在线</span> : <span className="muted">离线（最近可见）</span>}</td>
                  <td>{p.name}</td>
                  <td className="mono">{p.ip}:{p.port}</td>
                  <td className="mono">{p.deviceId.slice(0, 16)}…</td>
                  <td className="mono">{p.fp.slice(0, 16)}…</td>
                  <td>{fmtTime(p.seenAt)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
        <div style={{ marginTop: 12 }}>
          <strong>看不到对方？</strong>
          <ul className="plain muted">
            <li>确认两台电脑在同一局域网；对方已打开密传 LFT 且"允许被发现"为开。</li>
            <li>Windows 首次启动的防火墙授权请选"允许"（需放行 UDP 45872 / TCP 45871）。</li>
            <li>部分 WiFi（手机热点、访客网络）开启 AP 隔离，会拦截广播——本应用会自动逐台探测网段内设备，稍等 10 秒以上；仍未出现时用下方"手动添加 IP"。</li>
          </ul>
          <div className="row">
            <input
              placeholder="对方 IP，如 192.168.2.102"
              value={manualIp}
              onChange={(e) => setManualIp(e.target.value)}
              onKeyDown={(e) => { if (e.key === 'Enter') void addManual(); }}
            />
            <button onClick={() => void addManual()}>手动添加对端</button>
          </div>
          {manualMsg && <div className={`msg ${manualMsg.kind}`}>{manualMsg.text}</div>}
        </div>
      </div>
    </div>
  );
}
