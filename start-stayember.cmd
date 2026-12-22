@echo off
rem Double-click to start Stayember. First run installs what it needs.
cd /d "%~dp0"
if not exist node_modules\tesseract.js (
  echo Installing what Stayember needs. This can take a few minutes...
  call npm install || (echo npm install failed & pause & exit /b 1)
)
start "" /b cmd /c "timeout /t 2 >nul & start http://127.0.0.1:3220"
node src\server.js
pause
