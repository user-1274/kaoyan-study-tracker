'use strict';
// 命令行入口封装（核心实现位于 src/main/fetch-asr-wheels.js，随 Electron 一起打包）
const path = require('path');
const { downloadAndInstall } = require('../src/main/fetch-asr-wheels');

if (require.main === module) {
  const [pyExe, whDir] = process.argv.slice(2);
  if (!pyExe) {
    console.error('用法: node scripts/fetch-asr-wheels.js <python.exe> [wheelhouseDir]');
    process.exit(1);
  }
  const dir = whDir || path.join(path.dirname(pyExe), '..', '..', 'wheelhouse');
  downloadAndInstall({ pythonExe: pyExe, wheelhouseDir: dir, onLog: (m, lv) => console.log('[wheel-dl]', m) })
    .then((r) => { console.log('安装成功：', JSON.stringify(r)); process.exit(0); })
    .catch((e) => { console.error('安装失败：', e.message); process.exit(1); });
}
