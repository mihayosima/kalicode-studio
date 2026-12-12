#!/bin/bash
set -e
APP_DIR="/opt/kalicode"
LOG_FILE="/home/dev/.kalicode/daemon.log"

mkdir -p /home/dev/.kalicode /home/dev/workspace
chown -R 20000:20000 /home/dev/.kalicode /home/dev/workspace "$APP_DIR"

# Stop any prior kalicode tmux session, daemon, or stale ASR worker
tmux kill-session -t kalicode 2>/dev/null || true
pkill -f "dist/server.js" 2>/dev/null || true
pkill -f "/opt/kalicode-asr/worker.py" 2>/dev/null || true
sleep 0.5

# Start daemon as unprivileged uid=20000(dev) + gid=3003(sockets) via setpriv
# (Completely outside Android 0-9999 AID_* reserved UID range & preserves FBE keyring!)
tmux new-session -d -s kalicode "setpriv --reuid=20000 --regid=20000 --groups=20000,3003 /usr/bin/env -i HOME=/home/dev USER=dev LOGNAME=dev PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin KALICODE_WEB_DIR=$APP_DIR/web KALICODE_HOST=\${KALICODE_HOST:-127.0.0.1} KALICODE_PORT=\${KALICODE_PORT:-8787} node $APP_DIR/daemon/dist/server.js >> $LOG_FILE 2>&1"

sleep 1.5
if curl -sSf http://127.0.0.1:8787/api/health >/dev/null 2>&1; then
  echo "KaliCode Daemon v0.2 is UP on http://127.0.0.1:8787 (tmux: kalicode, uid=20000)"
else
  echo "KaliCode Daemon failed to respond! Recent log:"
  tail -n 30 "$LOG_FILE" 2>/dev/null || true
  exit 1
fi
