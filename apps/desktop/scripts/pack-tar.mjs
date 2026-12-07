// 生成保留 Unix 权限位的 tar.gz（Windows 内置 tar 不支持 --mode，故手写 tar 流）
// 用法：node pack-tar.mjs <源目录> <输出 .tar.gz>
// 全部文件权限 0100755、目录 040755（便携运行包统一可执行，无安全性敏感文件）
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

const [root, out] = process.argv.slice(2);
if (!root || !out) { console.error('用法：node pack-tar.mjs <源目录> <输出.tar.gz>'); process.exit(1); }

function tarHeader(name, size, mtimeSec, typeflag, mode) {
  const buf = Buffer.alloc(512);
  buf.write(name, 0, 'utf8');
  buf.write(mode + ' ', 100);                                  // mode（8 字节含空格）
  buf.write('0000000 ', 108);                                  // uid
  buf.write('0000000 ', 116);                                  // gid
  buf.write(size.toString(8).padStart(11, '0') + ' ', 124);    // size
  buf.write(mtimeSec.toString(8).padStart(11, '0') + ' ', 136);// mtime
  buf.write('        ', 148);                                  // checksum 占位
  buf[156] = typeflag.charCodeAt(0);
  buf.write('ustar', 257);
  buf.write('00', 263);
  let sum = 0;
  for (const b of buf) sum += b;
  buf.write(sum.toString(8).padStart(6, '0') + '\0 ', 148);
  return buf;
}

const blocks = [];
function walk(dir, rel) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, e.name);
    const r = rel ? rel + '/' + e.name : e.name;
    const st = fs.statSync(full);
    const mtime = Math.floor(st.mtimeMs / 1000);
    if (st.isDirectory()) {
      blocks.push(tarHeader(r + '/', 0, mtime, '5', '0000755'));
      walk(full, r);
    } else {
      blocks.push(tarHeader(r, st.size, mtime, '0', '0100755'));
      blocks.push(fs.readFileSync(full));
      const pad = (512 - (st.size % 512)) % 512;
      if (pad) blocks.push(Buffer.alloc(pad));
    }
  }
}
walk(root, '');
blocks.push(Buffer.alloc(1024)); // tar 结尾两个零块
const tarBuf = Buffer.concat(blocks);
fs.writeFileSync(out, zlib.gzipSync(tarBuf, { level: 6 }));
console.log('TAR-OK files=' + tarBuf.length + ' -> ' + out);
