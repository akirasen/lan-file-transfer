import React, { useEffect, useState } from 'react';
import { lft, unwrap } from '../types.ts';

const KEY_LABELS: Record<string, { label: string; hint: string; type: 'number' | 'bool' | 'text' }> = {
  'net.listen_port': { label: '监听端口', hint: 'TCP 端口（默认 45871），保存后立即重启监听生效', type: 'number' },
  'net.enable_mdns': { label: 'mDNS 发现', hint: '通过 _lft._tcp 广播本机，保存后立即生效', type: 'bool' },
  'net.allow_discover': { label: '允许被发现', hint: '关闭后仅被动接收，保存后立即生效', type: 'bool' },
  'net.rate_limit_bps': { label: '限速（字节/秒）', hint: '0 = 不限速', type: 'number' },
  'store.conflict': { label: '默认重名策略', hint: 'rename/overwrite/skip', type: 'text' },
  'store.min_free_bytes': { label: '最小剩余空间（字节）', hint: '低于该值拒收新包', type: 'number' },
  'sec.autolock_sec': { label: '会话自动锁定（秒）', hint: '认领会话空闲时长', type: 'number' },
  'sec.log_mask_filename': { label: '日志掩码文件名', hint: '审计日志中文件名掩码显示', type: 'bool' },
  'app.role': { label: '本机角色', hint: 'both / sender / receiver', type: 'text' },
  'app.language': { label: '界面语言', hint: 'zh-CN', type: 'text' },
};

export function Settings(): React.ReactElement {
  /** saved：已落库值（基准）；draft：编辑中草稿——点"保存更改"才写入 */
  const [saved, setSaved] = useState<Record<string, unknown>>({});
  const [draft, setDraft] = useState<Record<string, unknown>>({});
  const [saving, setSaving] = useState(false);
  const [msg, setMsg] = useState<{ kind: 'ok' | 'err'; text: string } | null>(null);
  const [dataInfo, setDataInfo] = useState<{ dataDir: string; source: 'env' | 'cfg' | 'default'; cfgPath: string } | null>(null);
  const [dataMsg, setDataMsg] = useState<{ kind: 'ok' | 'err'; text: string } | null>(null);

  useEffect(() => {
    unwrap(lft.settingsAll())
      .then((v) => { setSaved(v); setDraft({ ...v }); })
      .catch((e) => setMsg({ kind: 'err', text: e.message }));
    unwrap(lft.dataInfo()).then(setDataInfo).catch(() => { /* 忽略 */ });
  }, []);

  const pickNewDataDir = async (): Promise<void> => {
    setDataMsg(null);
    try {
      const d = await unwrap(lft.openDir());
      if (!d) return;
      const r = await unwrap(lft.dataChange(d));
      setDataInfo((i) => (i ? { ...i, source: 'cfg', cfgPath: r.cfgPath } : i));
      setDataMsg({ kind: 'ok', text: `已写入配置：${r.dataDir} —— 重启应用后生效（历史数据不自动迁移）。` });
    } catch (e) {
      setDataMsg({ kind: 'err', text: (e as Error).message });
    }
  };

  const dirty = Object.keys(KEY_LABELS).some((k) => String(draft[k] ?? '') !== String(saved[k] ?? ''));

  const setDraftValue = (key: string, value: unknown): void => setDraft((d) => ({ ...d, [key]: value }));

  const saveAll = async (): Promise<void> => {
    setSaving(true);
    setMsg(null);
    const errors: string[] = [];
    try {
      for (const key of Object.keys(KEY_LABELS)) {
        if (String(draft[key] ?? '') === String(saved[key] ?? '')) continue;
        try {
          const r = await unwrap(lft.settingsSet(key, draft[key]));
          setSaved((s) => ({ ...s, [key]: r.value }));
          setDraft((d) => ({ ...d, [key]: r.value }));
        } catch (e) {
          errors.push(`${KEY_LABELS[key]!.label}：${(e as Error).message}`);
        }
      }
      if (errors.length > 0) setMsg({ kind: 'err', text: '部分保存失败——' + errors.join('；') });
      else setMsg({ kind: 'ok', text: '设置已保存并生效（监听端口/发现模式变更已自动重启网络服务）。' });
    } finally {
      setSaving(false);
    }
  };

  const discard = (): void => {
    setDraft({ ...saved });
    setMsg(null);
  };

  return (
    <div>
      {msg && <div className={`msg ${msg.kind}`}>{msg.text}</div>}
      <div className="panel">
        <div className="row" style={{ justifyContent: 'space-between', alignItems: 'baseline' }}>
          <h3 style={{ margin: 0 }}>常规设置</h3>
          <div className="row" style={{ gap: 8 }}>
            <button className="btn ghost" onClick={discard} disabled={!dirty || saving}>放弃修改</button>
            <button className="btn" onClick={() => void saveAll()} disabled={!dirty || saving}>
              {saving ? '保存中…' : '保存更改'}
            </button>
          </div>
        </div>
        <p className="muted" style={{ fontSize: 12, marginTop: 4 }}>修改后需点"保存更改"才会生效；带"保存后立即生效"说明的网络项保存时自动重启监听与发现服务。</p>
        <table className="tbl">
          <thead><tr><th>项</th><th>值</th><th>说明</th></tr></thead>
          <tbody>
            {Object.entries(KEY_LABELS).map(([key, meta]) => {
              const v = draft[key];
              const asBool = v === true || v === 'true' || v === 1;
              return (
                <tr key={key}>
                  <td>{meta.label}</td>
                  <td>
                    {meta.type === 'bool' ? (
                      <select value={String(asBool)} onChange={(e) => setDraftValue(key, e.target.value === 'true')}>
                        <option value="true">开</option>
                        <option value="false">关</option>
                      </select>
                    ) : (
                      <input
                        value={String(v ?? '')}
                        onChange={(e) => setDraftValue(key, meta.type === 'number' ? Number(e.target.value) || 0 : e.target.value)}
                      />
                    )}
                  </td>
                  <td className="muted">{meta.hint}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      <div className="panel">
        <h3>数据目录</h3>
        {dataInfo ? (
          <>
            <div className="kv">
              <span className="k">当前目录</span><span className="mono">{dataInfo.dataDir}</span>
              <span className="k">来源</span>
              <span>{dataInfo.source === 'env' ? '环境变量 LFT_DATA_DIR（优先级最高）' : dataInfo.source === 'cfg' ? '配置文件 lft.cfg' : '系统默认'}</span>
              <span className="k">配置文件</span><span className="mono">{dataInfo.cfgPath}</span>
            </div>
            <div className="row" style={{ gap: 8, marginTop: 8 }}>
              <button className="btn ghost" onClick={() => void unwrap(lft.dataOpen()).catch((e) => setDataMsg({ kind: 'err', text: e.message }))}>打开目录</button>
              <button className="btn ghost" onClick={() => void pickNewDataDir()}>更改数据目录…</button>
            </div>
            {dataMsg && <div className={`msg ${dataMsg.kind}`}>{dataMsg.text}</div>}
            <p className="muted" style={{ fontSize: 12, marginTop: 6 }}>
              更改会写入 exe 同目录的 lft.cfg，<b>重启应用后生效</b>；历史数据不会自动迁移，如需保留请手动复制旧目录内容到新目录。
              环境变量 LFT_DATA_DIR 优先于 lft.cfg。
            </p>
          </>
        ) : (
          <span className="muted">加载中…</span>
        )}
      </div>
      <div className="panel">
        <h3>安全说明</h3>
        <ul className="plain muted">
          <li>账户口令永不落盘：密钥经 Argon2id 派生后仅封装在本地库与包内 keybag。</li>
          <li>解密会话密钥只存在于主进程内存，空闲自动锁定。</li>
          <li>审计日志为哈希链结构，篡改任意一条都会在校验时暴露。</li>
        </ul>
      </div>
    </div>
  );
}
