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
echo   144 - 本地 / 局域网模式
echo   本机：http://localhost:14400
echo.
echo   想让不同地方的朋友加入，请关闭本窗口后运行 start-online.bat。
echo   按 Ctrl+C 停止服务。
echo.

"%NODE_EXE%" server.js
pause
