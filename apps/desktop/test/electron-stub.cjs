/**
 * 冒烟用 Electron 主进程 API 桩：在 ELECTRON_RUN_AS_NODE 模式下验证
 * src/main/index.ts 的完整初始化链（存储/身份/证书/审计/IPC 注册/网络服务）。
 * 仅用于 test/smoke-main.ts 的 esbuild alias（electron → 本文件）。
 */
'use strict';

const registered = [];
const handlers = new Map();

class BrowserWindow {
  constructor() {
    this.webContents = { send: () => {} };
  }

  loadFile() {
    return Promise.resolve();
  }

  loadURL() {
    return Promise.resolve();
  }

  on() {}

  once() {}
}

module.exports = {
  app: {
    whenReady: () => Promise.resolve(),
    on: () => {},
    getVersion: () => '32.3.3-smoke',
    getPath: () => process.env['LFT_DATA_DIR'] || process.cwd(),
    quit: () => process.exit(0),
  },
  BrowserWindow,
  ipcMain: {
    handle: (channel, fn) => {
      registered.push(channel);
      handlers.set(channel, fn);
      console.log('[smoke] ipc:', channel);
    },
    removeHandler() {},
  },
  safeStorage: {
    isEncryptionAvailable: () => false,
    encryptString: (b) => b.toString('base64'),
    decryptString: (s) => Buffer.from(s, 'base64'),
  },
  dialog: {
    showOpenDialog: async () => ({ canceled: true, filePaths: [] }),
    showMessageBox: async () => ({ response: 0 }),
  },
  Menu: {
    buildFromTemplate: (t) => t,
    setApplicationMenu: () => {},
  },
  __smokeRegistered: registered,
  __smokeHandlers: handlers,
};
