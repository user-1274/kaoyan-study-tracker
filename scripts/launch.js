'use strict';

/**
 * 跨平台 Electron 启动器：
 * 清除从父进程（例如某些桌面 IDE / Agent 环境）继承来的 ELECTRON_RUN_AS_NODE 环境变量，
 * 避免 Electron 退化为纯 Node 运行。
 * 用法：node scripts/launch.js [传递给 Electron 的参数...]
 */

const { spawn } = require('child_process');
const path = require('path');

const electronPath = require('electron'); // 在纯 Node 中 require('electron') 返回可执行文件路径
const env = { ...process.env };
delete env.ELECTRON_RUN_AS_NODE;

const cwd = path.resolve(__dirname, '..');
const args = [cwd, ...process.argv.slice(2)];

const child = spawn(electronPath, args, { cwd, env, stdio: 'inherit' });
child.on('error', (err) => {
  console.error('启动 Electron 失败：', err);
  process.exit(1);
});
child.on('close', (code, signal) => {
  process.exit(code === null ? (signal ? 1 : 0) : code);
});
