import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import crypto from 'node:crypto';
import { StringDecoder } from 'node:string_decoder';
import type { RuntimeProcessInfo } from '@kalicode/shared';

interface PtyInstance {
  id: string;
  workspaceId: string;
  startedAt: number;
  proc: ChildProcessWithoutNullStreams;
}

const PYTHON_PTY_BRIDGE = `
import os, pty, select, signal, sys, fcntl, termios, struct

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
    def _on_term(_signum, _frame):
        try:
            os.kill(pid, signal.SIGTERM)
        except OSError:
            pass
    signal.signal(signal.SIGTERM, _on_term)
    winsize = struct.pack("HHHH", rows, cols, 0, 0)
    fcntl.ioctl(fd, termios.TIOCSWINSZ, winsize)
    stdin_fd = sys.stdin.fileno()
    stdout_fd = sys.stdout.fileno()
    try:
        while True:
            try:
                r, _, _ = select.select([fd, stdin_fd], [], [])
            except InterruptedError:
                break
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
    finally:
        try:
            os.close(fd)
        except OSError:
            pass
        try:
            os.kill(pid, signal.SIGTERM)
        except OSError:
            pass
        try:
            os.waitpid(pid, os.WNOHANG)
        except OSError:
            pass
`;

function sanitizeShellEnv(base: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...base, TERM: 'xterm-256color' };
  delete env.KALICODE_TOKEN;
  delete env.DEEPSEEK_API_KEY;
  delete env.ANTHROPIC_AUTH_TOKEN;
  return env;
}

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
    const clampDim = (value: number | undefined, fallback: number): number => {
      if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
      return Math.max(1, Math.min(1000, Math.round(value)));
    };
    const cols = String(clampDim(params.cols, 80));
    const rows = String(clampDim(params.rows, 24));

    let proc: ChildProcessWithoutNullStreams;
    const shellEnv = sanitizeShellEnv(process.env);
    if (process.platform === 'linux') {
      proc = spawn('python3', ['-u', '-c', PYTHON_PTY_BRIDGE, cols, rows], {
        cwd: params.cwd,
        env: shellEnv,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
    } else {
      // Fallback for Windows local dev testing
      proc = spawn('cmd.exe', [], {
        cwd: params.cwd,
        env: shellEnv,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
    }

    const outDecoder = new StringDecoder('utf-8');
    const errDecoder = new StringDecoder('utf-8');
    proc.stdin.on('error', () => {
      // ignore EPIPE when the child exits while a write is in flight
    });
    proc.stdout.on('data', (buf: Buffer) => params.onData(outDecoder.write(buf)));
    proc.stderr.on('data', (buf: Buffer) => params.onData(errDecoder.write(buf)));

    let exited = false;
    const emitExit = (code: number | null) => {
      if (exited) return;
      exited = true;
      this.sessions.delete(id);
      params.onExit(code);
    };
    proc.on('error', () => {
      emitExit(null);
    });
    proc.on('close', (code) => {
      emitExit(code);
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
    try {
      inst.proc.stdin.write(data);
    } catch {
      // ignore write errors on a closing pty
    }
  }

  close(ptyId: string): void {
    const inst = this.sessions.get(ptyId);
    if (!inst) return;
    this.sessions.delete(ptyId);
    try {
      inst.proc.kill('SIGTERM');
      const timer = setTimeout(() => {
        try {
          if (inst.proc.exitCode === null) inst.proc.kill('SIGKILL');
        } catch {
          // ignore
        }
      }, 1500);
      timer.unref?.();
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
