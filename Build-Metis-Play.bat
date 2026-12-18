@echo off
setlocal
set "ROOT=%~dp0"
set "TOOLS=%ROOT%Phase-0\toolchain"
set "JAVA_HOME=%TOOLS%\java\jdk-21.0.13.1+2"
set "ANDROID_HOME=%TOOLS%\sdk"
set "ANDROID_USER_HOME=%TOOLS%\metis-android"
set "GRADLE_USER_HOME=%TOOLS%\gradle-cache"
set "PATH=%ProgramFiles%\nodejs;%ProgramFiles%\Git\cmd;%SystemRoot%\System32\WindowsPowerShell\v1.0;%SystemRoot%\System32;%SystemRoot%"
pushd "%ROOT%app" || exit /b 1
if not exist "node_modules\ts-patch\bin\ts-patch.js" (
  call npm ci --no-audit --no-fund || goto :failed
)
node node_modules\ts-patch\bin\ts-patch.js install || goto :failed
call npm run prebuild || goto :failed
node node_modules\@angular\cli\bin\ng.js build --configuration productionWeb || goto :failed
node tools\copy-metis-notices.js dist || goto :failed
call npm run sync:android || goto :failed
call "%TOOLS%\gradle\gradle-8.14.3\bin\gradle.bat" -p android --no-daemon --console plain --init-script "%TOOLS%\google-cdn.init.gradle" :app:bundlePlayRelease || goto :failed
set "BUNDLE=Metis-unsigned.aab"
if defined METIS_UPLOAD_KEYSTORE set "BUNDLE=Metis-play.aab"
copy /y "android\app\build\outputs\bundle\playRelease\app-play-release.aab" "%ROOT%Phase-0\%BUNDLE%" || goto :failed
if defined METIS_UPLOAD_KEYSTORE "%JAVA_HOME%\bin\jarsigner.exe" -verify "%ROOT%Phase-0\%BUNDLE%" || goto :failed
popd
echo Built "%ROOT%Phase-0\%BUNDLE%"
exit /b 0
:failed
popd
exit /b 1
