@echo off
chcp 65001 >nul
setlocal
cd /d "%~dp0"

set "NODE_EXE=node"
set "BUNDLED_NODE=C:\Users\Admin\.dsh\dsh-runtimes\dsh-plugin-desktop-primary-runtime\dependencies\node\bin\node.exe"

if exist "%BUNDLED_NODE%" (
  set "NODE_EXE=%BUNDLED_NODE%"
) else (
  where node >nul 2>nul
  if errorlevel 1 (
    echo.
    echo 未找到 Node.js。请先安装 Node.js 18 或更高版本：https://nodejs.org/
    echo.
    pause
    exit /b 1
  )
)

where ssh >nul 2>nul
if errorlevel 1 (
  echo.
  echo 未找到 ssh。请先在“设置 - 应用 - 可选功能”中安装 OpenSSH 客户端，
  echo 或改用 start-online.bat。
  echo.
  pause
  exit /b 1
)

echo.
echo   144 - SSH 公网隧道模式
echo   这个方式不需要下载 cloudflared，也不需要注册账号。
echo.
echo   正在启动本地游戏服务...
start "144 游戏服务" /min "%NODE_EXE%" server.js
timeout /t 2 /nobreak >nul

echo.
echo   正在连接 localhost.run 免费隧道...
echo   连接成功后，本窗口会出现一个 https://xxxx.lhr.life 地址。
echo   请自己也用这个地址打开游戏、创建房间，再把邀请链接发给朋友。
echo   关闭本窗口后，公网地址立即失效。
echo.
echo   （如果一直卡住，可能是网络屏蔽了 SSH；可改用 start-online.bat）
echo.

ssh -p 22 -o StrictHostKeyChecking=no -o ConnectTimeout=15 -o ServerAliveInterval=30 -o ExitOnForwardFailure=yes -R 80:localhost:14400 nokey@localhost.run

echo.
echo   SSH 隧道已断开；公网地址已失效。
echo   如果不再玩，请同时关闭“144 游戏服务”窗口。
pause
