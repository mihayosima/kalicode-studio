#!/bin/bash
set -e
APP_DIR="/opt/kalicode"
LOG_FILE="/home/dev/.kalicode/daemon.log"
TARGET_HOST="${KALICODE_HOST:-127.0.0.1}"
TARGET_PORT="${KALICODE_PORT:-8787}"

mkdir -p /home/dev/.kalicode /home/dev/workspace
chown -R 20000:20000 /home/dev/.kalicode "$APP_DIR"
chown 20000:20000 /home/dev/workspace

# Rotate daemon log if it grows beyond 2MB
if [ -f "$LOG_FILE" ] && [ "$(wc -c < "$LOG_FILE" 2>/dev/null || echo 0)" -gt 2097152 ]; then
  mv -f "$LOG_FILE" "$LOG_FILE.old"
fi

# Seed fast DNS inside Kali chroot only if missing or empty (preserve Tailscale/VPN/custom DNS)
if [ ! -s /etc/resolv.conf ]; then
  cat > /etc/resolv.conf << 'EOF'
options timeout:1 attempts:2
nameserver 223.5.5.5
nameserver 119.29.29.29
nameserver 114.114.114.114
nameserver 8.8.8.8
EOF
fi

# Ensure /tmp/tmux-0 has safe owner & permissions (root:root 0700) before invoking tmux
chown 0:0 /tmp/tmux-0 2>/dev/null || true
chmod 700 /tmp/tmux-0 2>/dev/null || true

# Stop any prior kalicode tmux session, daemon, or stale ASR worker
tmux kill-session -t kalicode 2>/dev/null || true
pkill -TERM -f "/opt/kalicode/daemon/dist/server.js" 2>/dev/null || true
pkill -TERM -f "/opt/kalicode-asr/worker.py" 2>/dev/null || true
for _ in 1 2 3 4 5 6; do
  if ! pgrep -f "/opt/kalicode/daemon/dist/server.js" >/dev/null 2>&1 && \
     ! pgrep -f "/opt/kalicode-asr/worker.py" >/dev/null 2>&1; then
    break
  fi
  sleep 0.25
done
pkill -KILL -f "/opt/kalicode/daemon/dist/server.js" 2>/dev/null || true
pkill -KILL -f "/opt/kalicode-asr/worker.py" 2>/dev/null || true

# Start daemon as unprivileged uid=20000(dev) + gid=3003(sockets) via setpriv
# (Completely outside Android 0-9999 AID_* reserved UID range & preserves FBE keyring!)
tmux new-session -d -s kalicode "setpriv --no-new-privs --reuid=20000 --regid=20000 --groups=20000,3003 /usr/bin/env -i HOME=/home/dev USER=dev LOGNAME=dev PATH=/home/dev/.local/bin:/opt/node/current/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin KALICODE_WEB_DIR=$APP_DIR/web KALICODE_HOST=$TARGET_HOST KALICODE_PORT=$TARGET_PORT node $APP_DIR/daemon/dist/server.js >> $LOG_FILE 2>&1"

for _ in 1 2 3 4 5 6 7 8 9 10; do
  if curl -sSf "http://127.0.0.1:${TARGET_PORT}/api/health" >/dev/null 2>&1; then
    echo "KaliCode Daemon v0.2 is UP on http://${TARGET_HOST}:${TARGET_PORT} (tmux: kalicode, uid=20000)"
    exit 0
  fi
  sleep 0.3
done

echo "KaliCode Daemon failed to respond! Recent log:"
tail -n 30 "$LOG_FILE" 2>/dev/null || true
exit 1
