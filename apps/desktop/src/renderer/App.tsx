import React, { useEffect, useState } from 'react';
import { Home } from './pages/Home.tsx';
import { Accounts } from './pages/Accounts.tsx';
import { Send } from './pages/Send.tsx';
import { Receive } from './pages/Receive.tsx';
import { Logs } from './pages/Logs.tsx';
import { Settings } from './pages/Settings.tsx';
import { Help } from './pages/Help.tsx';
import { lft } from './types.ts';

const PAGES = [
  { key: 'home', label: '概览', el: () => <Home /> },
  { key: 'send', label: '发送', el: () => <Send /> },
  { key: 'receive', label: '接收 / 认领', el: () => <Receive /> },
  { key: 'accounts', label: '账户', el: () => <Accounts /> },
  { key: 'logs', label: '审计日志', el: () => <Logs /> },
  { key: 'settings', label: '设置', el: () => <Settings /> },
  { key: 'help', label: '帮助', el: () => <Help /> },
] as const;

export function App(): React.ReactElement {
  const [page, setPage] = useState<string>('home');

  // 菜单“帮助 → 使用说明”跳到帮助页
  useEffect(() => lft.onNav((p) => setPage(p)), []);

  const current = PAGES.find((p) => p.key === page) ?? PAGES[0];
  return (
    <>
      <aside className="sidebar">
        <div className="brand">密传 LFT</div>
        <nav>
          {PAGES.map((p) => (
            <button key={p.key} className={p.key === page ? 'active' : ''} onClick={() => setPage(p.key)}>
              {p.label}
            </button>
          ))}
        </nav>
      </aside>
      <main className="main" key={page}>
        <h2>{current.label}</h2>
        {current.el()}
      </main>
    </>
  );
}
