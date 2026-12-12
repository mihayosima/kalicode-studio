import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import crypto from 'node:crypto';
import type { RuntimeProcessInfo } from '@kalicode/shared';

interface PtyInstance {
  id: string;
  workspaceId: string;
  startedAt: number;
  proc: ChildProcessWithoutNullStreams;
}

const PYTHON_PTY_BRIDGE = `
import os, pty, select, sys, fcntl, termios, struct, json

cols = int(sys.argv[1]) if len(sys.argv) > 1 else 80
rows = int(sys.argv[2]) if len(sys.argv) > 2 else 24
shell = os.environ.get("SHELL", "/bin/bash")
if not os.path.exists(shell):
    shell = "/bin/sh"

pid, fd = pty.fork()
if pid == 0:
    os.environ["TERM"] = "xterm-256color"
    os.execvp(shell, [shell, "-i"])
else:
    winsize = struct.pack("HHHH", rows, cols, 0, 0)
    fcntl.ioctl(fd, termios.TIOCSWINSZ, winsize)
    stdin_fd = sys.stdin.fileno()
    stdout_fd = sys.stdout.fileno()
    while True:
        r, _, _ = select.select([fd, stdin_fd], [], [])
        if fd in r:
            try:
                data = os.read(fd, 4096)
                if not data:
                    break
                os.write(stdout_fd, data)
            except OSError:
                break
        if stdin_fd in r:
            try:
                data = os.read(stdin_fd, 4096)
                if not data:
                    break
                os.write(fd, data)
            except OSError:
                break
`;

export class TerminalBridge {
  private sessions = new Map<string, PtyInstance>();

  open(params: {
    workspaceId: string;
    cwd: string;
    cols?: number;
    rows?: number;
    onData: (chunk: string) => void;
    onExit: (code: number | null) => void;
  }): string {
    const id = 'pty_' + crypto.randomBytes(5).toString('hex');
    const cols = String(params.cols ?? 80);
    const rows = String(params.rows ?? 24);

    let proc: ChildProcessWithoutNullStreams;
    if (process.platform === 'linux') {
      proc = spawn('python3', ['-u', '-c', PYTHON_PTY_BRIDGE, cols, rows], {
        cwd: params.cwd,
        env: { ...process.env, TERM: 'xterm-256color' },
        stdio: ['pipe', 'pipe', 'pipe'],
      });
    } else {
      // Fallback for Windows local dev testing
      proc = spawn('cmd.exe', [], {
        cwd: params.cwd,
        env: process.env,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
    }

    proc.stdout.on('data', (buf: Buffer) => params.onData(buf.toString('utf-8')));
    proc.stderr.on('data', (buf: Buffer) => params.onData(buf.toString('utf-8')));
    proc.on('close', (code) => {
      this.sessions.delete(id);
      params.onExit(code);
    });

    this.sessions.set(id, { id, workspaceId: params.workspaceId, startedAt: Date.now(), proc });
    return id;
  }

  listProcesses(): RuntimeProcessInfo[] {
    const out: RuntimeProcessInfo[] = [];
    for (const inst of this.sessions.values()) {
      if (inst.proc.exitCode !== null || !inst.proc.pid) continue;
      out.push({
        id: inst.id,
        kind: 'pty',
        pid: inst.proc.pid,
        label: `终端 Shell (${inst.id})`,
        workspaceId: inst.workspaceId,
        status: 'running',
        startedAt: inst.startedAt,
      });
    }
    return out;
  }

  write(ptyId: string, data: string): void {
    const inst = this.sessions.get(ptyId);
    if (!inst || inst.proc.exitCode !== null) return;
    inst.proc.stdin.write(data);
  }

  close(ptyId: string): void {
    const inst = this.sessions.get(ptyId);
    if (!inst) return;
    this.sessions.delete(ptyId);
    try {
      inst.proc.kill('SIGTERM');
    } catch {
      // ignore
    }
  }

  closeAll(): void {
    for (const id of Array.from(this.sessions.keys())) {
      this.close(id);
    }
  }
}
