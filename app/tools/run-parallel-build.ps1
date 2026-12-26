param(
  [Parameter(Mandatory = $true)][string]$Stage,
  [Parameter(Mandatory = $true)][string]$Root,
  [Parameter(Mandatory = $true)][string]$Output,
  [Parameter(Mandatory = $true)][string]$Tools,
  [Parameter(Mandatory = $true)][string]$Gradle,
  [Parameter(Mandatory = $true)][string]$HostPy,
  [Parameter(Mandatory = $true)][int]$Jobs,
  [switch]$Serial,
  [switch]$NoDaemon
)

$ErrorActionPreference = 'Stop'
$AppDir = Join-Path $Root 'app'
$LogDir = Join-Path $Output 'logs'
New-Item -ItemType Directory -Force -Path $LogDir | Out-Null

function Run-CmdTrack([string]$Name, [string]$Script, [string]$LogFile) {
  Write-Host ("  -> Starting {0}..." -f $Name) -ForegroundColor Cyan
  $cmdPath = Join-Path $LogDir ("{0}.cmd" -f $Name)
  Set-Content -Path $cmdPath -Value "@echo off`r`n$Script`r`n" -Encoding ASCII
  if ($Serial) {
    & cmd.exe /d /c $cmdPath
    $code = $LASTEXITCODE
    if ($code -ne 0) {
      Write-Host ("  [FAIL] {0} exited with code {1}" -f $Name, $code) -ForegroundColor Red
      return $code
    }
    Write-Host ("  [OK] {0}" -f $Name) -ForegroundColor Green
    return 0
  }
  $errFile = "$LogFile.err"
  $proc = Start-Process -FilePath 'cmd.exe' -ArgumentList @('/d', '/c', ('"{0}"' -f $cmdPath)) `
    -WorkingDirectory $AppDir -NoNewWindow -PassThru `
    -RedirectStandardOutput $LogFile -RedirectStandardError $errFile
  # Cache Handle immediately so PowerShell 5.1 preserves ExitCode after exit.
  $null = $proc.Handle
  return [PSCustomObject]@{ Name = $Name; Proc = $proc; Log = $LogFile; Err = $errFile }
}

function Wait-Tracks([array]$Tracks) {
  if ($Serial) {
    foreach ($code in $Tracks) {
      if ($code -ne 0) { exit $code }
    }
    return
  }
  $failed = $false
  foreach ($t in $Tracks) {
    $t.Proc.WaitForExit()
    $t.Proc.Refresh()
    $code = if ($null -eq $t.Proc.ExitCode) { 1 } else { [int]$t.Proc.ExitCode }
    if ($code -ne 0) {
      $failed = $true
      Write-Host ("`n[FAIL] Track '{0}' exited with code {1}. Log tail:" -f $t.Name, $code) -ForegroundColor Red
      if (Test-Path $t.Log) { Get-Content $t.Log -Tail 40 }
      if (Test-Path $t.Err) { Get-Content $t.Err -Tail 40 }
    } else {
      Write-Host ("  [OK] Track '{0}' completed." -f $t.Name) -ForegroundColor Green
    }
  }
  if ($failed) { exit 1 }
}

switch ($Stage) {
  'stage2' {
    # Skip pip reinstall when requirements.txt is unchanged and PyInstaller is installed.
    $reqPath = Join-Path $Root 'lan-sync\requirements.txt'
    $buildDir = Join-Path $Output 'wifi-host-build'
    New-Item -ItemType Directory -Force -Path $buildDir | Out-Null
    $stampPath = Join-Path $buildDir '.requirements.sha256'
    $reqBytes = [System.IO.File]::ReadAllBytes($reqPath)
    $sha = [System.Security.Cryptography.SHA256]::Create()
    $reqHash = [BitConverter]::ToString($sha.ComputeHash($reqBytes)).Replace('-', '').ToLower()
    $sha.Dispose()
    $needPip = $true
    if (Test-Path -LiteralPath $stampPath) {
      $oldHash = (Get-Content -LiteralPath $stampPath -Raw).Trim()
      if ($oldHash -eq $reqHash) {
        & $HostPy -c "import PyInstaller, wsgidav" 2>$null
        if ($LASTEXITCODE -eq 0) { $needPip = $false }
      }
    }

    $pipStep = if ($needPip) {
      """$HostPy"" -m pip install --disable-pip-version-check --no-input --index-url https://pypi.org/simple -r ""$reqPath"" || exit /b 1`r`n" +
      "echo $reqHash> ""$stampPath"""
    } else {
      "echo Skipping pip install (requirements.txt unchanged and dependencies present)."
    }

    $wifiScript = @"
$pipStep
"$HostPy" -m PyInstaller --noconfirm --onedir --name metis-wifi-host --collect-all wsgidav --distpath "$Output\wifi-host-dist" --workpath "$Output\wifi-host-build" --specpath "$Output\wifi-host-build" "$Root\lan-sync\desktop_host.py" || exit /b 1
"@

    $winFrontendScript = @"
set "BROWSERSLIST_ENV=modern"
node node_modules\@angular\cli\bin\ng.js build --configuration production || exit /b 1
node tools\remove-woff.js || exit /b 1
node tools\copy-metis-notices.js .tmp/angular-dist || exit /b 1
call npm run electron:build || exit /b 1
"@

    $t1 = Run-CmdTrack 'win-frontend' $winFrontendScript (Join-Path $LogDir 'win-frontend.log')
    if ($Serial -and $t1 -ne 0) { exit $t1 }
    $t2 = Run-CmdTrack 'wifi-host' $wifiScript (Join-Path $LogDir 'wifi-host.log')
    Wait-Tracks @($t1, $t2)
  }

  'stage3' {
    $daemonFlag = if ($NoDaemon) { '--no-daemon' } else { '--daemon' }
    $winPackScript = @"
node node_modules\electron-builder\cli.js --win portable --x64 --publish never "--config.electronDist=$Tools\electron-win-x64" --config.directories.output=.tmp/metis-build || exit /b 1
if not exist ".tmp\metis-build\win-unpacked\resources\metis-wifi-host\host-build.sha256" (
  echo Missing bundled Windows Wi-Fi host marker host-build.sha256.
  exit /b 1
)
"@

    $androidScript = @"
set "BROWSERSLIST_ENV="
node node_modules\@angular\cli\bin\ng.js build --configuration productionWeb || exit /b 1
node tools\copy-metis-notices.js dist || exit /b 1
call npm run sync:android || exit /b 1
call "$Gradle" -p android $daemonFlag --parallel --rerun-tasks --max-workers=$Jobs --console plain --init-script "$Tools\google-cdn.init.gradle" :app:assemblePlayDebug || exit /b 1
call "$($env:ANDROID_HOME)\build-tools\36.0.0\apksigner.bat" verify "android\app\build\outputs\apk\play\debug\app-play-debug.apk" || exit /b 1
"@

    $t1 = Run-CmdTrack 'win-pack' $winPackScript (Join-Path $LogDir 'win-pack.log')
    if ($Serial -and $t1 -ne 0) { exit $t1 }
    $t2 = Run-CmdTrack 'android' $androidScript (Join-Path $LogDir 'android.log')
    Wait-Tracks @($t1, $t2)
  }

  default {
    throw "Unknown stage: $Stage"
  }
}
