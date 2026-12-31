@echo off
chcp 65001 >nul
setlocal
rem 兼容模式：关闭 GPU 硬件加速，适用于显卡驱动异常/远程桌面/受限环境黑屏或闪退的情况
set "ELECTRON_RUN_AS_NODE="
set "NODE_OPTIONS="
cd /d "%~dp0"

if not exist "node_modules\electron\dist\electron.exe" (
  echo [提示] 未找到已安装的 Electron，请先运行 npm install 或运行 dist 目录下的便携版。
  pause
  exit /b 1
)

start "考研学习进度助手" "%~dp0node_modules\electron\dist\electron.exe" --disable-gpu --disable-gpu-sandbox "%~dp0." %*
endlocal
