param(
  [string]$AdbPath = "",
  [string]$BindHost = "127.0.0.1",
  [int]$Port = 8787
)

$ErrorActionPreference = "Stop"
if (-not $env:ANDROID_ADB_SERVER_PORT) { $env:ANDROID_ADB_SERVER_PORT = "5037" }

$root = Split-Path -Parent $PSScriptRoot
if (-not $AdbPath) {
  $localAdb = Join-Path $root ".toolchain\sdk\platform-tools\adb.exe"
  $AdbPath = if (Test-Path $localAdb) { $localAdb } else { "adb" }
}
$stage = Join-Path $env:TEMP "kalicode_stage"
$tarball = Join-Path $env:TEMP "kalicode-deploy.tar.gz"

Write-Host "=== 1. Staging built artifacts ==="
if (Test-Path $stage) { Remove-Item -Recurse -Force $stage }
New-Item -ItemType Directory -Force -Path "$stage\shared\dist", "$stage\daemon\dist", "$stage\android-mcp\dist", "$stage\web" | Out-Null

Copy-Item "$root\packages\shared\package.json" "$stage\shared\"
Copy-Item -Recurse "$root\packages\shared\dist\*" "$stage\shared\dist\"
Copy-Item "$root\packages\daemon\package.json" "$stage\daemon\"
Copy-Item -Recurse "$root\packages\daemon\dist\*" "$stage\daemon\dist\"
Copy-Item "$root\packages\android-mcp\package.json" "$stage\android-mcp\"
Copy-Item -Recurse "$root\packages\android-mcp\dist\*" "$stage\android-mcp\dist\"
Copy-Item -Recurse "$root\packages\mobile\dist\*" "$stage\web\"

$startSh = (Get-Content -Raw "$root\scripts\start-kali.sh") -replace "`r`n", "`n"
[System.IO.File]::WriteAllText("$stage\start.sh", $startSh, (New-Object System.Text.UTF8Encoding($false)))

$workerPy = (Get-Content -Raw "$root\packages\asr-worker\worker.py") -replace "`r`n", "`n"
[System.IO.File]::WriteAllText("$stage\asr-worker.py", $workerPy, (New-Object System.Text.UTF8Encoding($false)))

$pkgJson = @'
{
  "name": "kalicode-kali-runtime",
  "private": true,
  "workspaces": ["shared", "daemon", "android-mcp"]
}
'@ -replace "`r`n", "`n"
[System.IO.File]::WriteAllText("$stage\package.json", $pkgJson, (New-Object System.Text.UTF8Encoding($false)))

if (Test-Path $tarball) { Remove-Item -Force $tarball }
Push-Location $stage
tar -czf $tarball .
Pop-Location

Write-Host "=== 2. Pushing bundle to OnePlus 7 Pro ==="
& $AdbPath push $tarball /data/local/tmp/kalicode-deploy.tar.gz
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }

Write-Host "=== 3. Installing & Starting Daemon in Kali (uid=20000) ==="
$kaliDeploy = @"
#!/bin/bash
set -e
mkdir -p /opt/kalicode /opt/kalicode-asr
rm -rf /opt/kalicode/web /opt/kalicode/shared/dist /opt/kalicode/daemon/dist /opt/kalicode/android-mcp/dist
tar -xzf /tmp/kalicode-deploy.tar.gz -C /opt/kalicode
rm -f /tmp/kalicode-deploy.tar.gz
mv /opt/kalicode/asr-worker.py /opt/kalicode-asr/worker.py
chmod +x /opt/kalicode/start.sh /opt/kalicode-asr/worker.py
chown -R 20000:20000 /opt/kalicode /opt/kalicode-asr
cd /opt/kalicode
if [ ! -d /opt/kalicode/node_modules/fastify ]; then
  npm install --omit=dev --registry=https://registry.npmmirror.com
fi
KALICODE_HOST=$BindHost KALICODE_PORT=$Port /opt/kalicode/start.sh
rm -f /tmp/deploy_kalicode.sh
"@ -replace "`r`n", "`n"

$b64 = [Convert]::ToBase64String([System.Text.Encoding]::UTF8.GetBytes($kaliDeploy))
$shellCmd = "su -c 'mv /data/local/tmp/kalicode-deploy.tar.gz /data/local/nhsystem/kali-arm64/tmp/kalicode-deploy.tar.gz && echo $b64 | base64 -d > /data/local/nhsystem/kali-arm64/tmp/deploy_kalicode.sh && chmod +x /data/local/nhsystem/kali-arm64/tmp/deploy_kalicode.sh && chroot /data/local/nhsystem/kali-arm64 /usr/bin/env -i HOME=/root PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin /bin/bash /tmp/deploy_kalicode.sh'"
& $AdbPath shell $shellCmd
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
