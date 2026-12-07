import React, { useEffect, useState } from 'react';
import { lft, unwrap, fmtTime, type AccountRow } from '../types.ts';

export function Accounts(): React.ReactElement {
  const [rows, setRows] = useState<AccountRow[]>([]);
  const [msg, setMsg] = useState<{ kind: 'ok' | 'err'; text: string } | null>(null);
  const [form, setForm] = useState({ account: '', displayName: '', org: '', password: '', password2: '' });
  const [pwdFor, setPwdFor] = useState<AccountRow | null>(null);
  const [pwd, setPwd] = useState({ oldPassword: '', newPassword: '', confirm: '' });

  const reload = (): void => {
    unwrap(lft.accountsList()).then((r) => setRows(r as AccountRow[])).catch((e) => setMsg({ kind: 'err', text: e.message }));
  };
  useEffect(reload, []);

  const create = async (): Promise<void> => {
    setMsg(null);
    if (!form.account.trim()) return setMsg({ kind: 'err', text: '账号不能为空' });
    if (form.password.length < 8) return setMsg({ kind: 'err', text: '口令至少 8 位' });
    if (form.password !== form.password2) return setMsg({ kind: 'err', text: '两次口令不一致' });
    try {
      await unwrap(lft.accountsCreate(form));
      setMsg({ kind: 'ok', text: `账户「${form.account}」已注册` });
      setForm({ account: '', displayName: '', org: '', password: '', password2: '' });
      reload();
    } catch (e) {
      setMsg({ kind: 'err', text: (e as Error).message });
    }
  };

  const toggle = async (r: AccountRow): Promise<void> => {
    try {
      await unwrap(lft.accountsSetStatus({ id: r.id, status: r.status === 'active' ? 'disabled' : 'active' }));
      reload();
    } catch (e) {
      setMsg({ kind: 'err', text: (e as Error).message });
    }
  };

  const changePwd = async (): Promise<void> => {
    if (!pwdFor) return;
    if (pwd.newPassword !== pwd.confirm) return setMsg({ kind: 'err', text: '两次新口令不一致' });
    try {
      await unwrap(lft.accountsChangePassword({ id: pwdFor.id, oldPassword: pwd.oldPassword, newPassword: pwd.newPassword }));
      setMsg({ kind: 'ok', text: '口令已更新（旧口令加密的历史包仍可由原 keybag 打开）' });
      setPwdFor(null);
    } catch (e) {
      setMsg({ kind: 'err', text: (e as Error).message });
    }
  };

  return (
    <div>
      {msg && <div className={`msg ${msg.kind}`}>{msg.text}</div>}
      <div className="panel">
        <h3>注册账户（发送方身份）</h3>
        <div className="row">
          <label className="field">账号<input value={form.account} onChange={(e) => setForm({ ...form, account: e.target.value })} placeholder="如 zhang.san" /></label>
          <label className="field">姓名<input value={form.displayName} onChange={(e) => setForm({ ...form, displayName: e.target.value })} placeholder="收件人可见" /></label>
          <label className="field">单位<input value={form.org} onChange={(e) => setForm({ ...form, org: e.target.value })} placeholder="收件人可见" /></label>
          <label className="field">口令（≥8 位）<input type="password" value={form.password} onChange={(e) => setForm({ ...form, password: e.target.value })} /></label>
          <label className="field">确认口令<input type="password" value={form.password2} onChange={(e) => setForm({ ...form, password2: e.target.value })} /></label>
          <button className="btn" onClick={() => void create()}>注册</button>
        </div>
      </div>
      <div className="panel">
        <h3>账户列表</h3>
        {rows.length === 0 ? (
          <span className="muted">暂无账户。发送文件前请先注册至少一个账户。</span>
        ) : (
          <table className="tbl">
            <thead>
              <tr><th>账号</th><th>姓名</th><th>单位</th><th>状态</th><th>口令版本</th><th>创建时间</th><th>操作</th></tr>
            </thead>
            <tbody>
              {rows.map((r) => (
                <tr key={r.id}>
                  <td>{r.account}</td>
                  <td>{r.displayName}</td>
                  <td>{r.org}</td>
                  <td><span className={`badge ${r.status === 'active' ? 'ok' : 'muted'}`}>{r.status === 'active' ? '启用' : '停用'}</span></td>
                  <td>v{r.mkVer ?? 1}</td>
                  <td>{fmtTime(r.createdAt)}</td>
                  <td>
                    <button className="btn ghost" onClick={() => void toggle(r)}>{r.status === 'active' ? '停用' : '启用'}</button>{' '}
                    <button className="btn ghost" onClick={() => { setPwdFor(r); setPwd({ oldPassword: '', newPassword: '', confirm: '' }); }}>改口令</button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
      {pwdFor && (
        <div className="panel">
          <h3>修改口令：{pwdFor.account}</h3>
          <div className="row">
            <label className="field">当前口令<input type="password" value={pwd.oldPassword} onChange={(e) => setPwd({ ...pwd, oldPassword: e.target.value })} /></label>
            <label className="field">新口令<input type="password" value={pwd.newPassword} onChange={(e) => setPwd({ ...pwd, newPassword: e.target.value })} /></label>
            <label className="field">确认新口令<input type="password" value={pwd.confirm} onChange={(e) => setPwd({ ...pwd, confirm: e.target.value })} /></label>
            <button className="btn" onClick={() => void changePwd()}>确认修改</button>
            <button className="btn ghost" onClick={() => setPwdFor(null)}>取消</button>
          </div>
        </div>
      )}
    </div>
  );
}
