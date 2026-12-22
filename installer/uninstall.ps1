# Removes what install.ps1 added. Chats and accounts are kept, and it says where they are.
$ErrorActionPreference = 'Stop'
$name = '__NAME__'
$root = Split-Path (Split-Path $PSScriptRoot)
$bin = Join-Path $root 'bin'
$nodeExe = Join-Path $root 'node\node.exe'
if (-not (Test-Path -LiteralPath (Join-Path $PSScriptRoot 'source.txt')) -or -not (Test-Path -LiteralPath $nodeExe)) {
  Write-Host "This copy of $name wasn't added by the install command, so there is nothing to uninstall"
  return
}
if (-not $env:STAYEMBER_YES -and (Read-Host "Remove $name from this computer? (y/n)") -notmatch '^\s*y(es)?\s*$') {
  Write-Host 'Kept it'
  return
}
try { [Console]::OutputEncoding = [Text.Encoding]::UTF8 } catch {} # Node.js writes UTF-8, and folder names can have accents
$data = & $nodeExe -e "import(require('url').pathToFileURL(process.argv[1]).href).then(m => console.log(m.defaultDataDir()))" (Join-Path $root 'app\src\store.js')
Set-Location -LiteralPath $env:USERPROFILE

$running = { @(Get-Process -Name node -ErrorAction SilentlyContinue | Where-Object { $_.Path -eq $nodeExe }) }
if ((& $running).Count) {
  $port = if ($env:STAYEMBER_PORT) { $env:STAYEMBER_PORT } else { 3220 }
  $ProgressPreference = 'SilentlyContinue'
  try { Invoke-WebRequest -Uri "http://127.0.0.1:$port/api/shutdown" -Method Post -Body '{}' -ContentType 'application/json' -UseBasicParsing -TimeoutSec 5 | Out-Null } catch {}
  for ($i = 0; $i -lt 10 -and (& $running).Count; $i++) { Start-Sleep -Milliseconds 500 }
  & $running | Stop-Process -Force -ErrorAction SilentlyContinue
  Start-Sleep -Milliseconds 500
}

if (-not $env:STAYEMBER_NO_SYSTEM_CHANGES) {
  $key = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey('Environment', $true)
  $userPath = [string]$key.GetValue('Path', '', 'DoNotExpandEnvironmentNames')
  if (($userPath -split ';') -contains $bin) {
    $key.SetValue('Path', (($userPath -split ';') | Where-Object { $_ -ne $bin }) -join ';', $key.GetValueKind('Path'))
    [Environment]::SetEnvironmentVariable('__NAME___PATH_CHANGED', $null, 'User')
  }
  $key.Close()
  Remove-Item -LiteralPath (Join-Path ([Environment]::GetFolderPath('Programs')) "$name.lnk") -Force -ErrorAction SilentlyContinue
}

# Only the folders the installer made, in case something else was put next to them
$left = @()
foreach ($part in 'app', 'node', 'setup', 'install.log', 'bin') {
  $path = Join-Path $root $part
  for ($try = 1; (Test-Path -LiteralPath $path) -and $try -le 6; $try++) {
    try { Remove-Item -LiteralPath $path -Recurse -Force } catch { Start-Sleep -Milliseconds 500 }
  }
  if (Test-Path -LiteralPath $path) { $left += $path }
}
if (-not (Get-ChildItem -LiteralPath $root -Force -ErrorAction SilentlyContinue)) { Remove-Item -LiteralPath $root -Force -ErrorAction SilentlyContinue }

if ($left.Count) { Write-Host "$name is removed, but these files were in use. Delete them yourself: $($left -join ', ')" -ForegroundColor Yellow }
else { Write-Host "$name is removed" -ForegroundColor Green }
Write-Host "Your chats and accounts are still in $data"
Write-Host 'Delete that folder too if you want nothing left'
