import React, { useEffect, useState } from 'react';
import { lft, unwrap } from '../types.ts';

interface AppInfo {
  version: string;
  deviceId: string;
  deviceName: string;
  certFp: string;
  dataDir: string;
  listening: boolean;
  listenPort: number;
  localIps: string[];
}

const STEPS_SEND: string[] = [
  '账户页 → 注册账户：填姓名 / 单位 / 账号 / 口令（口令通过可靠线下渠道告知接收方）；',
  '发送页 → 添加文件 → 勾选账户并输入其口令（不匹配会立即提示）→ 选择目标设备 → 加密并发送；',
  '审计日志页查看发送台账，可按文件名 / 姓名单位筛选并导出 CSV 归档。',
];
const STEPS_RECV: string[] = [
  '概览页确认对方设备在线（列表为空可“手动添加对端”输入对方 IP 探测）；',
  '接收 / 认领页 → 点“解锁认领…”输入发送方指定的账号与口令；',
  '勾选文件 → 选择保存目录与重名策略 → 解密保存（逐文件 BLAKE3 校验一致）。',
];
const FAQ: Array<[string, string]> = [
  ['看不到对方设备？', '确认两机同网段、对方“允许被发现”已开启、防火墙放行本应用；AP 隔离的 WiFi 请用概览页“手动添加对端”输入对方 IP。'],
  ['能发给对方、对方发我却提示“连接超时”？', '本机入站被防火墙拦截。应用启动时会尝试自动放行 TCP 45871 / UDP 45872；若无效，右键“以管理员身份运行”一次。'],
  ['口令连错被锁定？', '同一账户口令连错 5 次锁定 15 分钟，到期自动解锁；请核对发送方设置的确切口令（区分大小写）。'],
  ['提示“指纹不符”？', '对方重装过应用（设备身份已更换）。重新选择该设备即可建立新信任；如非本人操作请勿连接。'],
  ['收到的文件在哪里？', '解密保存到你选择的目录；收到的加密包在数据目录 inbox 下，收发台账在“审计日志”页。'],
];

export function Help(): React.ReactElement {
  const [info, setInfo] = useState<AppInfo | null>(null);
  useEffect(() => {
    unwrap(lft.info()).then((i) => setInfo(i as AppInfo)).catch(() => { /* 忽略 */ });
  }, []);

  return (
    <div>
      <div className="panel">
        <h3 style={{ fontSize: 18 }}>密传 LFT <span className="muted">v{info?.version ?? '…'}</span></h3>
        <p style={{ margin: '6px 0 0' }}>
          点对点局域网加密文件传输工具——文件不出内网、按账户口令端到端加密、收发双方自动留痕。
        </p>
      </div>

      <div className="panel">
        <h3>快速上手 · 我是发送方（A 电脑）</h3>
        <ol style={{ margin: 0, paddingLeft: 20, lineHeight: 1.9 }}>
          {STEPS_SEND.map((s, i) => <li key={i}>{s}</li>)}
        </ol>
        <h3 style={{ marginTop: 14 }}>快速上手 · 我是接收方（B 电脑）</h3>
        <ol style={{ margin: 0, paddingLeft: 20, lineHeight: 1.9 }}>
          {STEPS_RECV.map((s, i) => <li key={i}>{s}</li>)}
        </ol>
        <p style={{ margin: '10px 0 0', fontSize: 13 }}>
          两台电脑不在同一网络或自动发现不通时，可在发送页选“离线导出”生成 .lftpack 加密包，
          用 U 盘等转交，接收方在“接收 / 认领”页“导入离线包”，解锁流程相同。
        </p>
      </div>

      <div className="panel">
        <h3>本机信息</h3>
        {info ? (
          <div className="kv">
            <span className="k">设备名</span><span>{info.deviceName}</span>
            <span className="k">本机 IP</span>
            <span className="mono">{info.localIps.length > 0 ? info.localIps.join('，') : '（未检测到）'}</span>
            <span className="k">监听端口</span><span>{info.listenPort}（TCP，可在设置页修改）</span>
            <span className="k">接收服务</span>
            <span className={info.listening ? 'ok' : 'err'}>{info.listening ? '监听中' : '未监听'}</span>
            <span className="k">数据目录</span><span className="mono">{info.dataDir}</span>
          </div>
        ) : (
          <span className="muted">加载中…</span>
        )}
      </div>

      <div className="panel">
        <h3>常见问题速查</h3>
        <div className="kv" style={{ gridTemplateColumns: 'auto 1fr' }}>
          {FAQ.map(([q, a], i) => (
            <React.Fragment key={i}>
              <span className="k">{q}</span><span>{a}</span>
            </React.Fragment>
          ))}
        </div>
        <p style={{ margin: '10px 0 0', fontSize: 13 }} className="muted">
          更多说明请见《局域网加密文件传输工具-操作手册.docx》（随压缩包附带）。
        </p>
      </div>
    </div>
  );
}
