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

echo.
echo   144 - 公网联机模式
echo   正在启动本地服务并申请临时公网地址...
echo.
echo   首次运行会自动下载 Cloudflare Tunnel 客户端。
echo   出现 trycloudflare.com 网址后，把它发给朋友即可。
echo   如果失败（尤其提示 429），请关闭窗口后运行 start-ssh.bat。
echo.

"%NODE_EXE%" scripts\online.mjs
if errorlevel 1 pause
