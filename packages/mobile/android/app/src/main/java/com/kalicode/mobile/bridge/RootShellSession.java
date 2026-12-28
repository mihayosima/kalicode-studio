package com.kalicode.mobile.bridge;

import java.io.BufferedReader;
import java.io.BufferedWriter;
import java.io.InputStreamReader;
import java.io.OutputStreamWriter;
import java.nio.charset.StandardCharsets;
import java.util.UUID;
import java.util.concurrent.Executors;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.ScheduledFuture;
import java.util.concurrent.TimeUnit;

/**
 * Persistent root shell session (su -mm) inside the KaliCode App process.
 * Requests Magisk root once on first use and reuses the single interactive shell
 * for all root-backed operations (screencap, logcat, pm/am/dumpsys, file bridge,
 * and silent permission self-healing) — eliminating the need for a second daemon.
 */
public class RootShellSession {
    public static class ExecResult {
        public final int code;
        public final String output;

        public ExecResult(int code, String output) {
            this.code = code;
            this.output = output;
        }
    }

    private static final RootShellSession INSTANCE = new RootShellSession();

    private final ScheduledExecutorService watchdog = Executors.newSingleThreadScheduledExecutor(r -> {
        Thread t = new Thread(r, "kalicode-root-watchdog");
        t.setDaemon(true);
        return t;
    });

    private volatile Process proc;
    private volatile BufferedWriter stdin;
    private volatile BufferedReader stdout;
    private volatile boolean rootVerified = false;

    private RootShellSession() {}

    public static RootShellSession getInstance() {
        return INSTANCE;
    }

    public boolean isRootAvailable() {
        if (rootVerified && isAlive()) return true;
        try {
            ExecResult r = exec("id -u", 4000);
            rootVerified = (r.code == 0 && "0".equals(r.output.trim()));
        } catch (Exception e) {
            rootVerified = false;
        }
        return rootVerified;
    }

    private boolean isAlive() {
        Process p = proc;
        if (p == null) return false;
        try {
            p.exitValue();
            return false;
        } catch (IllegalThreadStateException alive) {
            return true;
        }
    }

    private void ensureStartedLocked() throws Exception {
        if (isAlive() && stdin != null && stdout != null) return;
        closeLocked();
        ProcessBuilder pb = new ProcessBuilder("su", "-mm");
        pb.redirectErrorStream(true);
        proc = pb.start();
        stdin = new BufferedWriter(new OutputStreamWriter(proc.getOutputStream(), StandardCharsets.UTF_8));
        stdout = new BufferedReader(new InputStreamReader(proc.getInputStream(), StandardCharsets.UTF_8));
    }

    private void closeLocked() {
        rootVerified = false;
        try {
            if (stdin != null) stdin.close();
        } catch (Exception ignored) {
        }
        try {
            if (stdout != null) stdout.close();
        } catch (Exception ignored) {
        }
        try {
            if (proc != null) proc.destroyForcibly();
        } catch (Exception ignored) {
        }
        stdin = null;
        stdout = null;
        proc = null;
    }

    public synchronized ExecResult exec(String command, long timeoutMs) throws Exception {
        ensureStartedLocked();
        final String marker = "__KALICODE_END_" + UUID.randomUUID().toString().replace("-", "") + "__";
        final String markerPrefix = marker + ":";

        final Process currentProc = proc;
        final BufferedReader currentStdout = stdout;
        final BufferedWriter currentStdin = stdin;
        ScheduledFuture<?> killer = watchdog.schedule(() -> {
            try {
                if (currentProc != null) currentProc.destroyForcibly();
            } catch (Exception ignored) {
            }
            try {
                if (currentStdout != null) currentStdout.close();
            } catch (Exception ignored) {
            }
            try {
                if (currentStdin != null) currentStdin.close();
            } catch (Exception ignored) {
            }
        }, Math.max(1000L, timeoutMs), TimeUnit.MILLISECONDS);

        try {
            stdin.write("{\n");
            stdin.write(command);
            stdin.write("\n}\n");
            stdin.write("printf '\\n" + marker + ":%d\\n' $?\n");
            stdin.flush();

            StringBuilder sb = new StringBuilder();
            int exitCode = -1;
            String line;
            boolean sawMarker = false;
            final int maxChars = 512 * 1024;

            while ((line = stdout.readLine()) != null) {
                if (line.startsWith(markerPrefix)) {
                    try {
                        exitCode = Integer.parseInt(line.substring(markerPrefix.length()).trim());
                    } catch (NumberFormatException ignored) {
                        exitCode = 0;
                    }
                    sawMarker = true;
                    break;
                }
                if (sb.length() < maxChars) {
                    if (sb.length() > 0) sb.append('\n');
                    sb.append(line);
                }
            }

            if (!sawMarker) {
                closeLocked();
                throw new RuntimeException("Root shell command timed out or terminated unexpectedly");
            }
            return new ExecResult(exitCode, sb.toString());
        } catch (Exception e) {
            closeLocked();
            throw e;
        } finally {
            killer.cancel(false);
        }
    }

    public static String shellQuote(String s) {
        return "'" + (s == null ? "" : s).replace("'", "'\\''") + "'";
    }
}
