# Runs the newest installer from the place this copy came from. Chats and accounts are kept.
$source = if ($env:STAYEMBER_SOURCE) { $env:STAYEMBER_SOURCE } else { (Get-Content -LiteralPath (Join-Path $PSScriptRoot 'source.txt') -Raw).Trim() }
$env:STAYEMBER_SOURCE = $source
if (-not $env:STAYEMBER_INSTALL_DIR) { $env:STAYEMBER_INSTALL_DIR = Split-Path (Split-Path $PSScriptRoot) }
[Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
$ProgressPreference = 'SilentlyContinue'
$file = Join-Path ([IO.Path]::GetTempPath()) "stayember-update-$PID.ps1"
try {
  Invoke-WebRequest -Uri "$source/install.ps1" -OutFile $file -UseBasicParsing
  Set-Location -LiteralPath $env:USERPROFILE # not inside the folder that gets replaced
  & $file
} catch {
  Write-Host "Couldn't get the update: $($_.Exception.Message)" -ForegroundColor Red
} finally {
  Remove-Item -LiteralPath $file -Force -ErrorAction SilentlyContinue
}
