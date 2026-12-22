@echo off
rem Makes the "stayember" command work in any Command Prompt or PowerShell window.
rem It adds one small file, %APPDATA%\npm\stayember.cmd, that points to this folder.
rem To undo: delete %APPDATA%\npm\stayember.cmd
setlocal
cd /d "%~dp0"
where node >nul 2>nul || (echo Node.js is needed first: https://nodejs.org & pause & exit /b 1)
if not exist node_modules (
  echo Installing what Stayember needs...
  call npm install || (echo npm install failed & pause & exit /b 1)
)
set "SHIMDIR=%APPDATA%\npm"
if not exist "%SHIMDIR%" mkdir "%SHIMDIR%"
> "%SHIMDIR%\stayember.cmd" echo @node "%~dp0bin\stayember.js" %%*
powershell -NoProfile -Command "$d = Join-Path $env:APPDATA 'npm'; $p = [Environment]::GetEnvironmentVariable('Path','User'); if (-not (($p -split ';') -contains $d)) { [Environment]::SetEnvironmentVariable('Path', (($p.TrimEnd(';') + ';' + $d).TrimStart(';')), 'User'); Write-Host 'Added' $d 'to your PATH.' }"
echo.
echo Done. Open a NEW terminal window and type:  stayember
echo (stayember help lists everything it can do)
pause
