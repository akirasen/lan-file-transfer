/**
 * 预加载脚本（Electron 32 仅支持 CJS preload）：contextBridge 暴露受控 IPC 面。
 * 所有结果统一形状 { ok, data } | { ok: false, error: { code, message, detail? } }。
 */
import { contextBridge, ipcRenderer } from 'electron';

export interface IpcOk<T> { ok: true; data: T }
export interface IpcErr { ok: false; error: { code: string; message: string; detail?: string } }
export type IpcResult<T> = IpcOk<T> | IpcErr;

export interface SendProgressEvent {
  stage: 'collect' | 'encrypt' | 'write' | 'push' | 'done';
  chunksDone?: number;
  chunkTotal?: number;
  bytesDone?: number;
  totalBytes?: number;
  host?: string;
  port?: number;
}

const invoke = <T>(channel: string, ...args: unknown[]): Promise<IpcResult<T>> => ipcRenderer.invoke(channel, ...args);

const api = {
  // —— 系统 ——
  info: () => invoke<{ version: string; deviceId: string; deviceName: string; certFp: string; dataDir: string; listening: boolean; listenPort: number; localIps: string[] }>('app:info'),
  openFiles: () => invoke<string[]>('dialog:openFiles'),
  openDir: () => invoke<string | null>('dialog:openDir'),
  // 发送进度事件订阅（返回解绑函数）
  onSendProgress: (cb: (p: SendProgressEvent) => void): (() => void) => {
    const listener = (_e: unknown, p: SendProgressEvent): void => cb(p);
    ipcRenderer.on('send:progress', listener as never);
    return () => ipcRenderer.removeListener('send:progress', listener as never);
  },
  // 菜单导航事件（帮助菜单“使用说明”→ 切到帮助页）
  onNav: (cb: (page: string) => void): (() => void) => {
    const listener = (_e: unknown, page: string): void => cb(page);
    ipcRenderer.on('app:nav', listener as never);
    return () => ipcRenderer.removeListener('app:nav', listener as never);
  },
  // —— 账户 ——
  accountsList: () => invoke<unknown[]>('accounts:list'),
  accountsCreate: (input: { account: string; displayName: string; org: string; password: string }) =>
    invoke<unknown>('accounts:create', input),
  accountsUnlock: (input: { account: string; password: string }) => invoke<unknown>('accounts:unlock', input),
  accountsSetStatus: (input: { id: string; status: 'active' | 'disabled' }) => invoke<boolean>('accounts:setStatus', input),
  accountsChangePassword: (input: { id: string; oldPassword: string; newPassword: string }) =>
    invoke<boolean>('accounts:changePassword', input),
  // —— 包记录 ——
  packagesList: (q: { direction?: 'sent' | 'received'; limit?: number }) => invoke<unknown[]>('packages:list', q),
  packageFiles: (packageId: string) => invoke<unknown[]>('packages:files', packageId),
  packageRecipients: (packageId: string) => invoke<unknown[]>('packages:recipients', packageId),
  packagesLedger: (q: { direction?: 'sent' | 'received' | 'imported'; limit?: number; fileName?: string; person?: string }) =>
    invoke<unknown[]>('packages:ledger', q),
  ledgerExport: (input: { direction: 'sent' | 'received'; fileName?: string; person?: string; destFile: string }) =>
    invoke<{ count: number; destFile: string }>('ledger:export', input),
  // —— 发送 ——
  sendCollect: (paths: string[]) => invoke<unknown>('send:collect', paths),
  sendVerifyPasswords: (recipients: Array<{ account: string; password: string }>) =>
    invoke<Array<{ account: string; ok: boolean; reason?: string }>>('send:verifyPasswords', recipients),
  sendStart: (input: unknown) => invoke<unknown>('send:start', input),
  sendCancel: (peer: { host: string; port: number }) => invoke<boolean>('send:cancel', peer),
  // —— 认领 ——
  claimUnlock: (input: { packagePath: string; account: string; password: string }) => invoke<unknown>('claim:unlock', input),
  claimManifest: (sessionId: string) => invoke<unknown>('claim:manifest', sessionId),
  claimDecrypt: (input: { sessionId: string; fileIds: string[]; destDir: string; conflict?: string }) =>
    invoke<unknown>('claim:decrypt', input),
  claimLock: (sessionId: string) => invoke<boolean>('claim:lock', sessionId),
  // —— 审计 ——
  auditQuery: (q: { limit?: number; eventPrefix?: string }) => invoke<unknown[]>('audit:query', q),
  auditVerify: () => invoke<unknown>('audit:verify'),
  auditExport: (destFile: string) => invoke<unknown>('audit:export', destFile),
  // —— 设置 / 对端 ——
  settingsAll: () => invoke<Record<string, unknown>>('settings:all'),
  settingsSet: (key: string, value: unknown) => invoke<{ key: string; value: unknown }>('settings:set', key, value),
  peersList: () => invoke<unknown[]>('peers:list'),
  peersAdd: (ip: string, port?: number) => invoke<{ sent: boolean; ip: string; port: number }>('peers:add', ip, port),
  peersClear: () => invoke<{ cleared: number }>('peers:clear'),
  // —— 数据目录（便携版手动修改，重启生效）——
  dataInfo: () => invoke<{ dataDir: string; source: 'env' | 'cfg' | 'default'; cfgPath: string; canWriteCfg: boolean }>('data:info'),
  dataChange: (newDir: string) => invoke<{ ok: boolean; cfgPath: string; dataDir: string; needRestart: boolean }>('data:change', newDir),
  dataOpen: () => invoke<boolean>('data:open'),
};

export type LftApi = typeof api;

contextBridge.exposeInMainWorld('lft', api);
