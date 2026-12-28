param(
  [string]$AdbPath = "",
  [switch]$SkipInstall
)

$ErrorActionPreference = "Continue"
$root = Split-Path -Parent $PSScriptRoot
$tc = Join-Path $root ".toolchain"
$androidDir = Join-Path $root "packages\mobile\android"
if (-not $AdbPath) {
  $localAdb = Join-Path $tc "sdk\platform-tools\adb.exe"
  $AdbPath = if (Test-Path $localAdb) { $localAdb } else { "adb" }
}

$env:JAVA_HOME = "$tc\jdk\current"
$env:ANDROID_HOME = "$tc\sdk"
$env:ANDROID_SDK_ROOT = "$tc\sdk"
$env:PATH = "$tc\jdk\current\bin;$tc\sdk\cmdline-tools\latest\bin;$env:PATH"
if (-not $env:ANDROID_ADB_SERVER_PORT) { $env:ANDROID_ADB_SERVER_PORT = "5037" }

Write-Host "=== 1. Build web assets & sync Capacitor Android ==="
Push-Location $root
npm -w @kalicode/mobile run build
if ($LASTEXITCODE -ne 0) { Pop-Location; exit $LASTEXITCODE }
Pop-Location

Push-Location (Join-Path $root "packages\mobile")
npx cap sync android
if ($LASTEXITCODE -ne 0) { Pop-Location; exit $LASTEXITCODE }
Pop-Location

# Ensure local.properties points to portable SDK
$sdkEscaped = ($tc + "\sdk") -replace "\\", "/"
"sdk.dir=$sdkEscaped" | Set-Content -Encoding ASCII (Join-Path $androidDir "local.properties")

Write-Host "=== 2. Build Android Debug APK (Gradle) ==="
Push-Location $androidDir
& .\gradlew.bat assembleDebug --no-daemon
$gradleExit = $LASTEXITCODE
Pop-Location
if ($gradleExit -ne 0) { exit $gradleExit }

$apk = Join-Path $androidDir "app\build\outputs\apk\debug\app-debug.apk"
if (!(Test-Path $apk)) {
  Write-Error "APK not found at $apk"
  exit 1
}
$sizeMB = [Math]::Round((Get-Item $apk).Length / 1MB, 2)
Write-Host "APK built successfully: $apk ($sizeMB MB)"

if (!$SkipInstall) {
  Write-Host "=== 3. Installing APK onto OnePlus 7 Pro via ADB ==="
  & $AdbPath install -r $apk
  if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
  Write-Host "=== 4. Launching KaliCode on OnePlus 7 Pro ==="
  & $AdbPath shell am start -n com.kalicode.mobile/.MainActivity
  if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
}
