/**
 * 手册截图 mock：为 renderer 注入假 IPC 层（window.lft）与演示数据，
 * 并按页面文件名自动执行点击/输入，使 headless 截图呈现真实 UI 的完整状态。
 * 仅用于文档截图，不进入应用打包。
 */
(function () {
  'use strict';
  var H64 = 'a3f8c2d1e4b5067789abcdef0123456789abcdef0123456789abcdef01234567';
  var FP64 = '60bbac02c964654420bf8e77c1041c3b9da7408c4e3b60e5bfcfe836057614ff';
  var ok = function (data) { return Promise.resolve({ ok: true, data: data }); };

  var ACCOUNTS = [
    { id: '11111111-1111-4111-8111-111111111111', account: 'zhang.san', displayName: '张三', org: '宏远科技有限公司', status: 'active', mkVer: 1, createdAt: '2026-12-01T09:12:40+08:00' },
    { id: '22222222-2222-4222-8222-222222222222', account: 'li.si', displayName: '李四', org: '宏远科技有限公司', status: 'active', mkVer: 1, createdAt: '2026-12-01T09:15:02+08:00' },
  ];
  var PEERS = [
    { deviceId: H64, name: '档案室-B机', ip: '192.168.1.23', port: 45871, fp: FP64, seenAt: '2026-12-01T14:20:11+08:00' },
  ];
  var SEND_FILES = [
    { name: '季度财务报表.xlsx', relPath: '季度财务报表.xlsx', absPath: 'D:\\工作文档\\2026Q4\\季度财务报表.xlsx', size: 1258291, digest: 'blake3:' + 'b'.repeat(64) },
    { name: '合同扫描件.pdf', relPath: '合同扫描件.pdf', absPath: 'D:\\工作文档\\2026Q4\\合同扫描件.pdf', size: 876543, digest: 'blake3:' + 'c'.repeat(64) },
  ];
  var LEDGER_SENT = [
    {
      packageId: '7f9d1a52-3c48-4b6e-9a10-58f2c0d3e771',
      direction: 'sent', createdAt: '2026-12-01T14:22:18+08:00',
      senderName: '张三', senderOrg: '宏远科技有限公司', senderDeviceName: '财务部-A机',
      totalBytes: 2134834, filePath: 'C:\\Users\\cz\\AppData\\Roaming\\lft\\outbox\\7f9d1a52….lftpack', jobState: 'DONE',
      files: [
        { name: '季度财务报表.xlsx', size: 1258291 },
        { name: '合同扫描件.pdf', size: 876543 },
      ],
      recipients: [
        { account: 'zhang.san', displayName: '张三', org: '宏远科技有限公司', note: '请今天下班前核对', state: 'completed' },
        { account: 'li.si', displayName: '李四', org: '宏远科技有限公司', note: '', state: 'claimed' },
      ],
    },
  ];
  var LEDGER_RECV = [
    {
      packageId: '4e6b8c21-90af-4d13-8c55-1f7a30b9d246',
      direction: 'received', createdAt: '2026-12-01T14:23:02+08:00',
      senderName: '张三', senderOrg: '宏远科技有限公司', senderDeviceName: '财务部-A机',
      totalBytes: 2134834, filePath: 'C:\\Users\\wk\\AppData\\Roaming\\lft\\inbox\\4e6b8c21….lftpack', jobState: 'DONE',
      files: [
        { name: '季度财务报表.xlsx', size: 1258291 },
        { name: '合同扫描件.pdf', size: 876543 },
      ],
      recipients: [
        { account: 'zhang.san', displayName: '张三', org: '宏远科技有限公司', note: '请今天下班前核对', state: 'completed' },
      ],
    },
  ];
  var AUDIT = [
    { seq: 1, ts: '2026-12-01T09:12:38+08:00', actor: 'system', event: 'device.created', object: 'device:local', detail: { device_id: H64.slice(0, 32) + '…', device_name: '财务部-A机' } },
    { seq: 2, ts: '2026-12-01T09:12:40+08:00', actor: 'operator', event: 'account.created', object: 'account:zhang.san', detail: { account: 'zhang.san', display_name: '张三', org: '宏远科技有限公司' } },
    { seq: 3, ts: '2026-12-01T14:22:05+08:00', actor: 'operator', event: 'package.created', object: 'package:7f9d1a52', detail: { files: 2, total_bytes: 2134834, recipients: ['zhang.san', 'li.si'] } },
    { seq: 4, ts: '2026-12-01T14:22:18+08:00', actor: 'device:财务部-A机', event: 'transfer.started', object: 'session:9c31…', detail: { peer: '192.168.1.23:45871', mode: 'online' } },
    { seq: 5, ts: '2026-12-01T14:22:41+08:00', actor: 'device:财务部-A机', event: 'transfer.completed', object: 'package:7f9d1a52', detail: { whole_digest_ok: true, chunks: 1, bytes: 2134834 } },
    { seq: 6, ts: '2026-12-01T14:23:22+08:00', actor: 'account:zhang.san', event: 'claim.login_ok', object: 'package:4e6b8c21', detail: { account: 'zhang.san', files: 2 } },
  ];
  var SETTINGS = {
    'net.listen_port': 45871, 'net.enable_mdns': true, 'net.allow_discover': true, 'net.rate_limit_bps': 0,
    'store.conflict': 'rename', 'store.min_free_bytes': 268435456, 'sec.autolock_sec': 600, 'sec.log_mask_filename': false,
    'app.role': 'both', 'app.language': 'zh-CN',
  };
  var MANIFEST_ITEMS = [
    { file_id: 'f1f1f1f1-1111-4111-8111-111111111111', name: '季度财务报表.xlsx', rel_path: '季度财务报表.xlsx', size: 1258291, mtime: '2026-12-01T09:02:11+08:00', digest: 'blake3:' + 'b'.repeat(64), chunk_count: 1, nonce_prefix: 'AAAAAAAAAAAAAAAAAAAAAA==' },
    { file_id: 'f2f2f2f2-2222-4222-8222-222222222222', name: '合同扫描件.pdf', rel_path: '合同扫描件.pdf', size: 876543, mtime: '2026-12-01T09:05:47+08:00', digest: 'blake3:' + 'c'.repeat(64), chunk_count: 1, nonce_prefix: 'BBBBBBBBBBBBBBBBBBBBBB==' },
  ];

  var api = {
    info: function () { return ok({ version: '1.0.5', deviceId: H64, deviceName: '财务部-A机', certFp: FP64, dataDir: 'C:\\Users\\cz\\AppData\\Roaming\\lft', listening: true }); },
    openFiles: function () { return ok(['D:\\工作文档\\2026Q4\\季度财务报表.xlsx', 'D:\\工作文档\\2026Q4\\合同扫描件.pdf']); },
    openDir: function () { return ok('D:\\收文\\12月归档'); },
    accountsList: function () { return ok(ACCOUNTS); },
    accountsCreate: function () { return ok({ id: 'x' }); },
    accountsUnlock: function () { return ok({}); },
    accountsSetStatus: function () { return ok(true); },
    accountsChangePassword: function () { return ok(true); },
    packagesList: function (q) { return ok(q && q.direction === 'received' ? [
      { id: '4e6b8c21-90af-4d13-8c55-1f7a30b9d246', direction: 'received', headerDigest: 'blake3:' + 'd'.repeat(64), senderDeviceId: H64, senderDeviceName: '财务部-A机', recipientCount: 1, fileCount: 2, totalBytes: 2134834, contentState: 'ready', filePath: 'C:\\Users\\wk\\AppData\\Roaming\\lft\\inbox\\4e6b8c21….lftpack', createdAt: '2026-12-01T14:23:02+08:00' },
    ] : []); },
    packageFiles: function () { return ok([]); },
    packageRecipients: function () { return ok([]); },
    packagesLedger: function (q) { return ok(q && q.direction === 'sent' ? LEDGER_SENT : LEDGER_RECV); },
    sendCollect: function () { return ok(SEND_FILES); },
    sendStart: function (input) { return ok({ packageId: '7f9d1a52-3c48-4b6e-9a10-58f2c0d3e771', packPath: 'C:\\Users\\cz\\AppData\\Roaming\\lft\\outbox\\7f9d1a52….lftpack', totalBytes: 2134834 }); },
    sendCancel: function () { return ok(true); },
    claimUnlock: function (input) { return ok({ sessionId: 'e2a4c6b8901d4f7ea1b3c5d6e7f809a1', sender: { name: '张三', org: '宏远科技有限公司' }, note: '请今天下班前核对', createdAt: '2026-12-01T14:22:05+08:00' }); },
    claimManifest: function () { return ok({ items: MANIFEST_ITEMS }); },
    claimDecrypt: function () { return ok(MANIFEST_ITEMS.map(function (f, i) { return { fileId: f.file_id, name: f.name, destPath: 'D:\\收文\\12月归档\\' + f.name, verified: true }; })); },
    claimLock: function () { return ok(true); },
    auditQuery: function () { return ok(AUDIT); },
    auditVerify: function () { return ok({ ok: true, count: 6, headHash: 'e5e9f1a2b3c4d5e6f7a8b9c0d1e2f3a4b5c6d7e8f9a0b1c2d3e4f5a6b7c8d9e0' }); },
    auditExport: function () { return ok({ count: 6, destFile: 'D:\\收文\\lft-audit.json' }); },
    settingsAll: function () { return ok(SETTINGS); },
    settingsSet: function (k, v) { SETTINGS[k] = v; return ok(true); },
    peersList: function () { return ok(PEERS); },
  };
  window.lft = api;

  // —— 截图自动化（按页面文件名执行点击/输入序列）——
  function q(sel, root) { return (root || document).querySelector(sel); }
  function qa(sel, root) { return Array.prototype.slice.call((root || document).querySelectorAll(sel)); }
  function byText(sel, text, exact) {
    return qa(sel).filter(function (e) {
      var t = (e.textContent || '').trim();
      return exact ? t === text : t.indexOf(text) !== -1;
    })[0];
  }
  function setInput(el, val) {
    var proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    var d = Object.getOwnPropertyDescriptor(proto, 'value');
    d.set.call(el, val);
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
  }
  function setSelect(el, matchText) {
    var opt = qa('option', el).filter(function (o) { return o.textContent.indexOf(matchText) !== -1; })[0];
    if (!opt) return false;
    el.value = opt.value;
    el.dispatchEvent(new Event('change', { bubbles: true }));
    return true;
  }
  function waitSelectOption(el, matchText, timeout) {
    return new Promise(function (res, rej) {
      var t0 = Date.now();
      (function poll() {
        if (setSelect(el, matchText)) return res(true);
        if (Date.now() - t0 > (timeout || 9000)) return rej(new Error('timeout option: ' + matchText));
        setTimeout(poll, 60);
      })();
    });
  }
  function waitSel(sel, timeout) {
    return new Promise(function (res, rej) {
      var t0 = Date.now();
      (function poll() {
        var el = q(sel);
        if (el) return res(el);
        if (Date.now() - t0 > (timeout || 9000)) return rej(new Error('timeout: ' + sel));
        setTimeout(poll, 40);
      })();
    });
  }
  function waitText(sel, text, timeout) {
    return new Promise(function (res, rej) {
      var t0 = Date.now();
      (function poll() {
        var el = byText(sel, text);
        if (el) return res(el);
        if (Date.now() - t0 > (timeout || 9000)) return rej(new Error('timeout text: ' + text));
        setTimeout(poll, 40);
      })();
    });
  }
  function sleep(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }
  function nav(label) { return waitText('aside nav button', label).then(function (b) { b.click(); return sleep(120); }); }
  function go(fn) {
    fn().catch(function (e) {
      var d = document.createElement('pre');
      d.style.cssText = 'color:#b00;white-space:pre-wrap;margin:8px;';
      d.textContent = '[截图自动化失败] ' + (e && e.message || e);
      document.body.appendChild(d);
    });
  }

  var page = (location.pathname.split('/').pop() || 'index.html').toLowerCase();
  window.addEventListener('DOMContentLoaded', function () {
    setTimeout(function () {
      if (page === 'home.html' || page === 'index.html') {
        go(function () { return waitText('h3', '局域网对端').then(function () { return sleep(400); }); });
      } else if (page === 'accounts.html') {
        go(function () { return nav('账户').then(function () { return waitText('h3', '账户列表'); }).then(function () { return sleep(300); }); });
      } else if (page === 'send.html') {
        go(function () {
          return nav('发送').then(function () { return waitText('button', '添加文件'); })
            .then(function () { byText('button', '添加文件').click(); return waitText('th', '包内路径'); })
            .then(function () { qa('tbody input[type=checkbox]').forEach(function (c) { c.click(); }); return sleep(150); })
            .then(function () {
              var pwds = qa('.panel input[type=password]');
              setInput(pwds[0], 'Zs#2026lft'); setInput(pwds[1], 'Ls#2026lft');
              var notes = qa('input[placeholder="仅该账户可见"]');
              setInput(notes[0], '请今天下班前核对'); setInput(notes[1], '附件为签约版');
              var sel = qa('select').filter(function (s) { return qa('option', s).some(function (o) { return o.textContent.indexOf('选择在线设备') !== -1; }); })[0];
              return waitSelectOption(sel, '档案室-B机');
            })
            .then(function () { return sleep(400); });
        });
      } else if (page === 'receive.html') {
        go(function () {
          return nav('接收 / 认领').then(function () { return waitText('button', '解锁认领'); })
            .then(function () { byText('button', '解锁认领').click(); return waitText('h3', '解锁：'); })
            .then(function () {
              setInput(q('input[placeholder="发送方指定的账户名"]'), 'zhang.san');
              setInput(q('.panel input[type=password]'), 'Zs#2026lft');
              return sleep(120);
            })
            .then(function () { var bs = qa('button').filter(function (b) { return b.textContent.trim() === '解锁'; }); bs[0].click(); return waitText('h3', '文件清单'); })
            .then(function () {
              setInput(q('input[placeholder="选择或输入目录"]'), 'D:\\收文\\12月归档');
              return sleep(400);
            });
        });
      } else if (page === 'logs.html') {
        go(function () {
          return nav('审计日志').then(function () { return waitText('h3', '发送台账'); })
            .then(function () { return waitText('h3', '接收台账'); })
            .then(function () { return waitText('h3', '原始审计事件链'); })
            .then(function () { q('.tbl tbody tr').click(); return waitText('td', '包号：'); })
            .then(function () { return sleep(350); });
        });
      } else if (page === 'settings.html') {
        go(function () { return nav('设置').then(function () { return waitText('h3', '安全说明'); }).then(function () { return sleep(300); }); });
      }
    }, 60);
  });
})();
