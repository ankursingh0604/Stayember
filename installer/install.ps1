# Installs __NAME__ on Windows, or updates it. No admin rights and no Node.js needed.
#
#   irm __SOURCE__/install.ps1 | iex
#
# Everything goes into %LOCALAPPDATA%\Programs\__NAME__:
#   node\   a private copy of Node.js from nodejs.org
#   app\    __NAME__ itself, and its packages from npm
#   bin\    the "__COMMAND__" command (this folder is added to your PATH)
# It also adds a Start menu shortcut. To remove it all: __COMMAND__ uninstall
#
# This file is a template. installer/build.mjs fills in the names from config.json.

function Install-App {
  $ErrorActionPreference = 'Stop'
  $ProgressPreference = 'SilentlyContinue' # the progress bar makes downloads many times slower
  $name = '__NAME__'
  $command = '__COMMAND__'
  $source = if ($env:STAYEMBER_SOURCE) { $env:STAYEMBER_SOURCE.TrimEnd('/') } else { '__SOURCE__' }
  $root = if ($env:STAYEMBER_INSTALL_DIR) { $env:STAYEMBER_INSTALL_DIR } else { Join-Path $env:LOCALAPPDATA "Programs\$name" }
  $tar = Join-Path $env:SystemRoot 'System32\tar.exe'

  function Step($text) { Write-Host "  $text" }
  function Get-File($url, $file, $sha256) {
    for ($try = 1; ; $try++) {
      try { Invoke-WebRequest -Uri $url -OutFile $file -UseBasicParsing; break }
      catch {
        if ($try -ge 3) { throw "Couldn't download $url. Check your internet connection and run the command again. ($($_.Exception.Message))" }
        Start-Sleep -Seconds (2 * $try)
      }
    }
    if ($sha256 -and (Get-FileHash -LiteralPath $file -Algorithm SHA256).Hash -ne $sha256) {
      throw "The download from $url is damaged. Run the command again."
    }
  }
  function Expand-Archive2($file, $dir) {
    New-Item -ItemType Directory -Force $dir | Out-Null
    & $tar -xf $file -C $dir
    if ($LASTEXITCODE -ne 0) { throw "Couldn't unpack $file. Check that the disk isn't full." }
  }
  # Virus scanners often hold new files open for a moment, so moving a folder is tried a few times.
  function Move-Folder($from, $to) {
    for ($try = 1; ; $try++) {
      try { Move-Item -LiteralPath $from -Destination $to; return }
      catch { if ($try -ge 10) { throw }; Start-Sleep -Milliseconds 500 }
    }
  }

  if (-not [Environment]::Is64BitOperatingSystem -or -not (Test-Path -LiteralPath $tar)) {
    throw "$name needs 64-bit Windows 10 (version 1803) or newer."
  }
  [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12

  $app = Join-Path $root 'app'
  $node = Join-Path $root 'node'
  $bin = Join-Path $root 'bin'
  $work = Join-Path $root 'setup'
  $log = Join-Path $root 'install.log'
  $updating = Test-Path -LiteralPath (Join-Path $app 'package.json')

  Write-Host ''
  Write-Host $(if ($updating) { "Updating $name" } else { "Installing $name" })
  if (Test-Path -LiteralPath $work) { Remove-Item -LiteralPath $work -Recurse -Force }
  New-Item -ItemType Directory -Force $work, $bin | Out-Null

  try {
    Get-File "$source/latest.json" "$work\latest.json"
    $latest = Get-Content -LiteralPath "$work\latest.json" -Raw | ConvertFrom-Json

    # 1. Node.js, only when it's missing or a different version is needed
    $nodeExe = Join-Path $node 'node.exe'
    $haveNode = if (Test-Path -LiteralPath $nodeExe) { & $nodeExe --version } else { '' }
    $nodeDir = $node
    if ($haveNode -ne "v$($latest.node.version)") {
      Step 'Downloading Node.js (about 36 MB)'
      $folder = "node-v$($latest.node.version)-win-x64"
      Get-File "https://nodejs.org/dist/v$($latest.node.version)/$folder.zip" "$work\node.zip" $latest.node.sha256
      Expand-Archive2 "$work\node.zip" "$work\node"
      $nodeDir = "$work\node\$folder"
      # "npm install -g" from this copy (used to add Claude Code) goes to the usual npm
      # folder, so it isn't lost when this copy of Node.js is replaced.
      [IO.File]::WriteAllText("$nodeDir\node_modules\npm\npmrc", 'prefix=${APPDATA}\npm' + "`n")
    }

    # 2. The app and its packages, prepared next to the old version so a failed update changes nothing
    Step "Downloading $name $($latest.version)"
    Get-File "$source/$($latest.file)" "$work\app.tar.gz" $latest.sha256
    Expand-Archive2 "$work\app.tar.gz" "$work\app"
    Step 'Downloading the packages it uses (can take a few minutes)'
    $oldPath = $env:Path
    $oldPlace = Get-Location
    try {
      $env:Path = "$nodeDir;$oldPath"
      Set-Location -LiteralPath "$work\app"
      $ErrorActionPreference = 'Continue' # npm writes ordinary notes to the error stream
      # No package scripts: none are needed, and ffmpeg is fetched on the first audio or video file.
      & "$nodeDir\npm.cmd" ci --omit=dev --ignore-scripts --no-audit --no-fund --no-update-notifier *> $log
      $code = $LASTEXITCODE
    } finally {
      $ErrorActionPreference = 'Stop'
      Set-Location -LiteralPath $oldPlace.Path
      $env:Path = $oldPath
    }
    if ($code -ne 0) { throw "Couldn't download the packages. Check your internet connection and run the command again. Details: $log" }
    [IO.File]::WriteAllText("$work\app\installer\source.txt", $source)

    # 3. Stop the copy that is running from this folder, if any, then swap in the new one
    $running = { @(Get-Process -Name node -ErrorAction SilentlyContinue | Where-Object { $_.Path -eq $nodeExe }) }
    if ((& $running).Count) {
      Step "Closing $name"
      $port = if ($env:STAYEMBER_PORT) { $env:STAYEMBER_PORT } else { 3220 }
      try { Invoke-WebRequest -Uri "http://127.0.0.1:$port/api/shutdown" -Method Post -Body '{}' -ContentType 'application/json' -UseBasicParsing -TimeoutSec 5 | Out-Null } catch {}
      for ($i = 0; $i -lt 10 -and (& $running).Count; $i++) { Start-Sleep -Milliseconds 500 }
      & $running | Stop-Process -Force -ErrorAction SilentlyContinue
      Start-Sleep -Milliseconds 500
    }
    if ($nodeDir -ne $node) {
      if (Test-Path -LiteralPath $node) { Move-Folder $node "$work\old-node" }
      Move-Folder $nodeDir $node
    }
    if (Test-Path -LiteralPath $app) { Move-Folder $app "$work\old-app" }
    try { Move-Folder "$work\app" $app }
    catch {
      if (Test-Path -LiteralPath "$work\old-app") { Move-Folder "$work\old-app" $app }
      throw
    }
  } finally {
    Remove-Item -LiteralPath $work -Recurse -Force -ErrorAction SilentlyContinue
  }

  # 4. The command. It finds its files next to itself, so any user name works. "update" and
  # "uninstall" replace or delete this very file, so "(goto) 2>nul" first makes cmd let go of it.
  $psRun = 'powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0..\app\installer'
  $shim = @(
    '@echo off'
    'setlocal'
    "if /i `"%~1`"==`"update`" (goto) 2>nul & $psRun\update.ps1`""
    "if /i `"%~1`"==`"uninstall`" (goto) 2>nul & $psRun\uninstall.ps1`""
    'set "PATH=%PATH%;%~dp0..\node;%APPDATA%\npm"'
    "`"%~dp0..\node\node.exe`" `"%~dp0..\app\bin\__BIN__`" %*"
  ) -join "`r`n"
  $shimFile = Join-Path $bin "$command.cmd"
  # Left alone when unchanged, because an update may be running from it right now
  if (-not (Test-Path -LiteralPath $shimFile) -or [IO.File]::ReadAllText($shimFile) -ne "$shim`r`n") {
    [IO.File]::WriteAllText($shimFile, "$shim`r`n")
  }
  New-Item -ItemType Directory -Force (Join-Path $env:APPDATA 'npm') | Out-Null

  # 5. PATH, for new windows and this one. Read raw, so entries like %USERPROFILE%\x stay as they are.
  if (-not $env:STAYEMBER_NO_SYSTEM_CHANGES) {
    $key = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey('Environment', $true)
    $userPath = [string]$key.GetValue('Path', '', 'DoNotExpandEnvironmentNames')
    $kind = if ($userPath) { $key.GetValueKind('Path') } else { 'ExpandString' }
    if (($userPath -split ';') -notcontains $bin) {
      $key.SetValue('Path', (@($userPath.TrimEnd(';'), $bin) | Where-Object { $_ }) -join ';', $kind)
      [Environment]::SetEnvironmentVariable('__NAME___PATH_CHANGED', $null, 'User') # tells Windows to reread PATH
    }
    $key.Close()

    $lnk = Join-Path ([Environment]::GetFolderPath('Programs')) "$name.lnk"
    $s = (New-Object -ComObject WScript.Shell).CreateShortcut($lnk)
    $s.TargetPath = $shimFile
    $s.Arguments = 'app'
    $s.WorkingDirectory = $env:USERPROFILE
    $s.WindowStyle = 7
    $s.IconLocation = Join-Path $app 'installer\icon.ico'
    $s.Description = "Open $name"
    $s.Save()
  }
  if (($env:Path -split ';') -notcontains $bin) { $env:Path = "$env:Path;$bin" }

  Write-Host ''
  Write-Host "$name $($latest.version) is ready" -ForegroundColor Green
  Write-Host "  Open it any time from the Start menu, or type: $command app"
  Write-Host "  Use it in the terminal: $command"
  Write-Host "  Update or remove it: $command update, $command uninstall"
  Write-Host ''
  # Started on its own, so the app in the background doesn't hold on to this window's output
  $open = Start-Process -FilePath $shimFile -ArgumentList 'app' -WorkingDirectory $env:USERPROFILE -WindowStyle Hidden -PassThru
  if ($open -and $open.WaitForExit(30000) -and $open.ExitCode) {
    Write-Host "  $name didn't open by itself. Type this to see why: $command serve" -ForegroundColor Yellow
  }
}

try { Install-App }
catch {
  Write-Host ''
  Write-Host "The __NAME__ setup stopped: $($_.Exception.Message)" -ForegroundColor Red
}
