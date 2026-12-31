@echo off
chcp 65001 >nul
setlocal
rem 清除可能从父进程继承的 ELECTRON_RUN_AS_NODE，保证 Electron 以桌面模式启动
set "ELECTRON_RUN_AS_NODE="
set "NODE_OPTIONS="
cd /d "%~dp0"

if not exist "node_modules\electron\dist\electron.exe" (
  echo [提示] 未找到已安装的 Electron，请先在本目录运行 npm install，或直接运行 dist 文件夹里的便携版 exe。
  pause
  exit /b 1
)

start "考研学习进度助手" "%~dp0node_modules\electron\dist\electron.exe" "%~dp0." %*
endlocal
