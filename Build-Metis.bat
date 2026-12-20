@echo off
setlocal
set "ROOT=%~dp0"
set "OUTPUT=%ROOT%Phase-0"
set "TOOLS=%OUTPUT%\toolchain"
set "JAVA_HOME=%TOOLS%\java\jdk-21.0.13.1+2"
set "ANDROID_HOME=%TOOLS%\sdk"
set "ANDROID_USER_HOME=%TOOLS%\metis-android"
set "GRADLE_USER_HOME=%TOOLS%\gradle-cache"
set "GRADLE=%TOOLS%\gradle\gradle-8.14.3\bin\gradle.bat"
set "CSC_IDENTITY_AUTO_DISCOVERY=false"
rem Keep cmd.exe below its environment expansion limit.
set "PATH=%ProgramFiles%\nodejs;%ProgramFiles%\Git\cmd;%SystemRoot%\System32\WindowsPowerShell\v1.0;%SystemRoot%\System32;%SystemRoot%"

set "STEP=checking the local build tools"
where node.exe >nul 2>&1 || goto :failed
where git.exe >nul 2>&1 || goto :failed
if not exist "%JAVA_HOME%\bin\java.exe" goto :failed
if not exist "%ANDROID_HOME%\platforms\android-36\android.jar" goto :failed
if not exist "%GRADLE%" goto :failed
if not exist "%TOOLS%\electron-win-x64\electron.exe" goto :failed
if not exist "%TOOLS%\google-cdn.init.gradle" goto :failed
if not exist "%ANDROID_USER_HOME%\debug.keystore" (
  echo Restore the existing Android debug.keystore before building an update.
  goto :failed
)

pushd "%ROOT%app" || goto :failed
if not exist "node_modules\ts-patch\bin\ts-patch.js" (
  set "STEP=installing npm dependencies"
  call npm ci --no-audit --no-fund || goto :build_failed
)
set "STEP=preparing the shared frontend"
node node_modules\ts-patch\bin\ts-patch.js install || goto :build_failed
call npm run prebuild || goto :build_failed

set "STEP=building the Windows executable"
set "HOST_PY=%OUTPUT%\lan-sync-env\Scripts\python.exe"
if not exist "%HOST_PY%" (
  echo Create the Wi-Fi host Python environment first using lan-sync\README.md.
  goto :build_failed
)
"%HOST_PY%" -m pip install --index-url https://pypi.org/simple -r "%ROOT%lan-sync\requirements.txt" || goto :build_failed
"%HOST_PY%" -m PyInstaller --noconfirm --onedir --name metis-wifi-host --collect-all wsgidav --distpath "%OUTPUT%\wifi-host-dist" --workpath "%OUTPUT%\wifi-host-build" --specpath "%OUTPUT%\wifi-host-build" "%ROOT%lan-sync\desktop_host.py" || goto :build_failed
set "BROWSERSLIST_ENV=modern"
node node_modules\@angular\cli\bin\ng.js build --configuration production || goto :build_failed
node tools\remove-woff.js || goto :build_failed
node tools\copy-metis-notices.js .tmp/angular-dist || goto :build_failed
call npm run electron:build || goto :build_failed
node node_modules\electron-builder\cli.js --win portable --x64 --publish never "--config.electronDist=%TOOLS%\electron-win-x64" --config.directories.output=.tmp/metis-build || goto :build_failed

set "STEP=verifying the bundled Windows Wi-Fi host"
if not exist ".tmp\metis-build\win-unpacked\resources\metis-wifi-host\host-build.sha256" goto :build_failed

set "STEP=building and verifying the Android APK"
set "BROWSERSLIST_ENV="
node node_modules\@angular\cli\bin\ng.js build --configuration productionWeb || goto :build_failed
node tools\copy-metis-notices.js dist || goto :build_failed
call npm run sync:android || goto :build_failed
call "%GRADLE%" -p android --no-daemon --console plain --init-script "%TOOLS%\google-cdn.init.gradle" :app:assemblePlayDebug || goto :build_failed
set "APK=android\app\build\outputs\apk\play\debug\app-play-debug.apk"
call "%ANDROID_HOME%\build-tools\36.0.0\apksigner.bat" verify "%APK%" || goto :build_failed

set "STEP=copying the finished packages"
copy /y ".tmp\metis-build\metis.exe" "%OUTPUT%\Metis.exe" >nul || goto :build_failed
copy /y "%APK%" "%OUTPUT%\Metis.apk" >nul || goto :build_failed
rem Refresh Explorer after replacing the executable at the same path.
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%ROOT%app\tools\refresh-build-icon.ps1" -Path "%OUTPUT%\Metis.exe"
if errorlevel 1 echo Warning: Could not refresh the Windows Explorer icon cache. 1>&2
popd
echo Built "%OUTPUT%\Metis.exe" and "%OUTPUT%\Metis.apk"
exit /b 0

:build_failed
popd
:failed
echo Build failed while %STEP%. 1>&2
exit /b 1
