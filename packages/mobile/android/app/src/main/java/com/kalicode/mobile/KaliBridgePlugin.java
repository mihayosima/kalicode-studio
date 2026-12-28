package com.kalicode.mobile;

import android.Manifest;
import android.content.Context;
import android.content.Intent;
import android.media.AudioFormat;
import android.media.AudioRecord;
import android.media.MediaRecorder;
import android.os.Build;
import android.os.VibrationEffect;
import android.os.Vibrator;
import android.util.Base64;

import com.getcapacitor.JSObject;
import com.getcapacitor.PermissionState;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.getcapacitor.annotation.Permission;
import com.getcapacitor.annotation.PermissionCallback;
import com.kalicode.mobile.bridge.KaliBridgeHttpServer;
import com.kalicode.mobile.bridge.RootBridgeHandlers;
import com.kalicode.mobile.bridge.RootShellSession;

import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.ByteBuffer;
import java.nio.ByteOrder;
import java.nio.charset.StandardCharsets;

@CapacitorPlugin(
        name = "KaliBridge",
        permissions = {
                @Permission(alias = "microphone", strings = {Manifest.permission.RECORD_AUDIO})
        }
)
public class KaliBridgePlugin extends Plugin {
    private static final int SAMPLE_RATE = 16000;
    private static volatile KaliBridgePlugin activeInstance = null;
    private static volatile JSObject pendingOpenSession = null;

    private final Object pcmLock = new Object();
    private final Object recordLifecycleLock = new Object();
    private static final int MAX_PCM_BYTES = SAMPLE_RATE * 2 * 180; // 3 minutes max

    private volatile boolean isRecording = false;
    private volatile boolean isStreaming = false;
    private volatile AudioRecord audioRecord = null;
    private Thread recordThread = null;
    private Thread streamThread = null;
    private ByteArrayOutputStream pcmBuffer = null;
    private long recordStartMs = 0;

    @Override
    public void load() {
        super.load();
        activeInstance = this;
        KaliBridgeHttpServer.ensureStarted(getContext());
    }

    @Override
    protected void handleOnDestroy() {
        if (activeInstance == this) {
            activeInstance = null;
        }
        super.handleOnDestroy();
    }

    public static boolean dispatchHardwareBack() {
        KaliBridgePlugin inst = activeInstance;
        if (inst == null || !inst.hasListeners("androidBack")) return false;
        JSObject ev = new JSObject();
        ev.put("timestamp", System.currentTimeMillis());
        inst.notifyListeners("androidBack", ev);
        return true;
    }

    public static void dispatchOpenSession(String sessionId, String workspaceId) {
        if (sessionId == null || sessionId.trim().isEmpty()) return;
        JSObject ev = new JSObject();
        ev.put("sessionId", sessionId.trim());
        if (workspaceId != null && !workspaceId.trim().isEmpty()) {
            ev.put("workspaceId", workspaceId.trim());
        }
        ev.put("timestamp", System.currentTimeMillis());
        pendingOpenSession = ev;
        KaliBridgePlugin inst = activeInstance;
        if (inst != null) {
            inst.notifyListeners("openSession", ev);
        }
    }

    @PluginMethod
    public void consumePendingOpenSession(PluginCall call) {
        JSObject ev = pendingOpenSession;
        pendingOpenSession = null;
        if (ev != null) {
            call.resolve(ev);
        } else {
            JSObject empty = new JSObject();
            empty.put("sessionId", "");
            call.resolve(empty);
        }
    }

    @PluginMethod
    public void minimizeApp(PluginCall call) {
        getActivity().runOnUiThread(() -> getActivity().moveTaskToBack(true));
        call.resolve();
    }

    private boolean isEndpointHealthy(String urlStr) {
        try {
            URL url = new URL(urlStr);
            HttpURLConnection conn = (HttpURLConnection) url.openConnection();
            conn.setConnectTimeout(1000);
            conn.setReadTimeout(1000);
            conn.setRequestMethod("GET");
            int code = conn.getResponseCode();
            conn.disconnect();
            return code == 200;
        } catch (Exception e) {
            return false;
        }
    }

    private boolean isDaemonHealthy() {
        return isEndpointHealthy("http://127.0.0.1:8787/api/health");
    }

    @PluginMethod
    public void ensureAndroidBridge(PluginCall call) {
        new Thread(() -> {
            KaliBridgeHttpServer.ensureStarted(getContext());
            boolean rootOk = RootShellSession.getInstance().isRootAvailable();
            if (rootOk) {
                try {
                    RootBridgeHandlers.handleBootstrap();
                } catch (Exception ignored) {
                }
            }
            JSObject ret = new JSObject();
            ret.put("ok", KaliBridgeHttpServer.isRunning());
            ret.put("rootAvailable", rootOk);
            call.resolve(ret);
        }).start();
    }

    @PluginMethod
    public void ensureDaemonRunning(PluginCall call) {
        new Thread(() -> {
            KaliBridgeHttpServer.ensureStarted(getContext());
            JSObject ret = new JSObject();
            if (isDaemonHealthy()) {
                ret.put("started", true);
                ret.put("message", "already running");
                call.resolve(ret);
                return;
            }
            try {
                String cmd = "chroot /data/local/nhsystem/kali-arm64 /usr/bin/env -i HOME=/root PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin /opt/kalicode/start.sh";
                // Use Magisk --mount-master (-mm) so chroot sees NetHunter's global /dev/pts & /proc mounts
                Process proc = new ProcessBuilder("su", "-mm", "-c", cmd).redirectErrorStream(true).start();
                StringBuilder out = new StringBuilder();
                try (InputStream is = proc.getInputStream()) {
                    byte[] buf = new byte[512];
                    int n;
                    while ((n = is.read(buf)) > 0) {
                        if (out.length() < 2000) {
                            out.append(new String(buf, 0, n, StandardCharsets.UTF_8));
                        }
                    }
                }
                boolean finished = proc.waitFor(20, java.util.concurrent.TimeUnit.SECONDS);
                if (!finished) {
                    proc.destroyForcibly();
                }
                boolean ok = isDaemonHealthy();
                ret.put("started", ok);
                ret.put("message", ok ? "booted via su -mm" : ("daemon not healthy: " + out.toString().trim()));
                call.resolve(ret);
            } catch (Exception e) {
                ret.put("started", false);
                ret.put("message", e.getMessage());
                call.resolve(ret);
            }
        }).start();
    }

    @PluginMethod
    public void startKeepAlive(PluginCall call) {
        String title = call.getString("title", "KaliCode Studio 运行中");
        String text = call.getString("text", "下拉通知栏可随时一键停止全部后台任务");
        Intent intent = new Intent(getContext(), KaliKeepAliveService.class);
        intent.putExtra("title", title);
        intent.putExtra("text", text);
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                getContext().startForegroundService(intent);
            } else {
                getContext().startService(intent);
            }
            JSObject ret = new JSObject();
            ret.put("active", true);
            call.resolve(ret);
        } catch (Exception e) {
            JSObject ret = new JSObject();
            ret.put("active", false);
            call.resolve(ret);
        }
    }

    @PluginMethod
    public void stopKeepAlive(PluginCall call) {
        Intent intent = new Intent(getContext(), KaliKeepAliveService.class);
        getContext().stopService(intent);
        JSObject ret = new JSObject();
        ret.put("active", false);
        call.resolve(ret);
    }

    @PluginMethod
    public void vibrate(PluginCall call) {
        String style = call.getString("style", "light");
        try {
            Vibrator v = (Vibrator) getContext().getSystemService(Context.VIBRATOR_SERVICE);
            if (v != null && v.hasVibrator()) {
                long ms = "heavy".equals(style) ? 26 : ("medium".equals(style) ? 14 : 8);
                int amp = "heavy".equals(style) ? 185 : ("medium".equals(style) ? 110 : 60);
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                    v.vibrate(VibrationEffect.createOneShot(ms, amp));
                } else {
                    v.vibrate(ms);
                }
            }
        } catch (Exception ignored) {
        }
        call.resolve();
    }

    @PluginMethod
    public void setSystemBars(PluginCall call) {
        boolean dark = Boolean.TRUE.equals(call.getBoolean("dark", true));
        boolean fullscreen = Boolean.TRUE.equals(call.getBoolean("fullscreen", true));
        if (getActivity() instanceof MainActivity) {
            ((MainActivity) getActivity()).applySystemBarAppearance(dark, fullscreen);
        }
        call.resolve();
    }

    @PluginMethod
    public void startRecording(PluginCall call) {
        if (getPermissionState("microphone") != PermissionState.GRANTED) {
            requestPermissionForAlias("microphone", call, "micPermissionCallback");
            return;
        }
        boolean enableStream = Boolean.TRUE.equals(call.getBoolean("streaming", true));
        beginAudioRecord(call, enableStream);
    }

    @PermissionCallback
    private void micPermissionCallback(PluginCall call) {
        if (getPermissionState("microphone") == PermissionState.GRANTED) {
            boolean enableStream = Boolean.TRUE.equals(call.getBoolean("streaming", true));
            beginAudioRecord(call, enableStream);
        } else {
            call.reject("未授予麦克风录音权限");
        }
    }

    private void beginAudioRecord(PluginCall call, boolean enableStream) {
        if (isRecording) {
            JSObject ret = new JSObject();
            ret.put("recording", true);
            call.resolve(ret);
            return;
        }
        try {
            int minBuf = AudioRecord.getMinBufferSize(
                    SAMPLE_RATE,
                    AudioFormat.CHANNEL_IN_MONO,
                    AudioFormat.ENCODING_PCM_16BIT
            );
            int bufSize = Math.max(minBuf * 2, 4096);
            audioRecord = new AudioRecord(
                    MediaRecorder.AudioSource.VOICE_RECOGNITION,
                    SAMPLE_RATE,
                    AudioFormat.CHANNEL_IN_MONO,
                    AudioFormat.ENCODING_PCM_16BIT,
                    bufSize
            );
            if (audioRecord.getState() != AudioRecord.STATE_INITIALIZED) {
                audioRecord.release();
                audioRecord = null;
                call.reject("初始化原生麦克风失败");
                return;
            }
            pcmBuffer = new ByteArrayOutputStream(SAMPLE_RATE * 2 * 12);
            isRecording = true;
            isStreaming = enableStream;
            recordStartMs = System.currentTimeMillis();
            audioRecord.startRecording();

            recordThread = new Thread(() -> {
                byte[] chunk = new byte[2048];
                long lastEmit = 0;
                while (isRecording) {
                    AudioRecord ar = audioRecord;
                    if (ar == null) break;
                    int read = ar.read(chunk, 0, chunk.length);
                    if (read > 0) {
                        synchronized (pcmLock) {
                            if (pcmBuffer != null && pcmBuffer.size() < MAX_PCM_BYTES) {
                                int allowed = Math.min(read, MAX_PCM_BYTES - pcmBuffer.size());
                                pcmBuffer.write(chunk, 0, allowed);
                            }
                        }
                        long now = System.currentTimeMillis();
                        if (now - lastEmit >= 65) {
                            lastEmit = now;
                            double sumSq = 0;
                            int samples = read / 2;
                            for (int i = 0; i + 1 < read; i += 2) {
                                short s = (short) ((chunk[i] & 0xff) | (chunk[i + 1] << 8));
                                double norm = s / 32768.0;
                                sumSq += norm * norm;
                            }
                            double rms = samples > 0 ? Math.sqrt(sumSq / samples) : 0;
                            double level = Math.min(1.0, rms * 5.8);
                            JSObject ev = new JSObject();
                            ev.put("level", level);
                            ev.put("elapsedMs", now - recordStartMs);
                            notifyListeners("voiceLevel", ev);
                        }
                    }
                }
            });
            recordThread.start();

            // Live Streaming Partial ASR Loop (~850ms interval directly to local sherpa-onnx worker :8789)
            if (enableStream) {
                streamThread = new Thread(() -> {
                    int lastSentBytes = 0;
                    // Cap live partial window to last 15s to avoid O(N^2) copy/upload on long recordings
                    final int maxWindowBytes = SAMPLE_RATE * 2 * 15;
                    while (isRecording && isStreaming) {
                        try {
                            Thread.sleep(820);
                        } catch (InterruptedException ignored) {
                            break;
                        }
                        if (!isRecording || !isStreaming) break;
                        byte[] snapshot;
                        synchronized (pcmLock) {
                            if (pcmBuffer == null || pcmBuffer.size() < SAMPLE_RATE) continue; // wait >= 0.5s audio
                            if (pcmBuffer.size() == lastSentBytes) continue;
                            byte[] all = pcmBuffer.toByteArray();
                            lastSentBytes = all.length;
                            if (all.length > maxWindowBytes) {
                                snapshot = new byte[maxWindowBytes];
                                System.arraycopy(all, all.length - maxWindowBytes, snapshot, 0, maxWindowBytes);
                            } else {
                                snapshot = all;
                            }
                        }
                        String partial = transcribeSnapshotLocal(snapshot);
                        if (isRecording && partial != null && !partial.isEmpty()) {
                            JSObject ev = new JSObject();
                            ev.put("text", partial);
                            ev.put("elapsedMs", System.currentTimeMillis() - recordStartMs);
                            notifyListeners("voicePartial", ev);
                        }
                    }
                });
                streamThread.start();
            }

            JSObject ret = new JSObject();
            ret.put("recording", true);
            call.resolve(ret);
        } catch (Exception e) {
            isRecording = false;
            isStreaming = false;
            AudioRecord ar = audioRecord;
            audioRecord = null;
            if (ar != null) {
                try { ar.stop(); } catch (Exception ignored) {}
                try { ar.release(); } catch (Exception ignored) {}
            }
            call.reject("启动录音异常: " + e.getMessage());
        }
    }

    private String transcribeSnapshotLocal(byte[] pcm) {
        HttpURLConnection conn = null;
        try {
            byte[] wav = wrapPcmAsWav(pcm, SAMPLE_RATE, 1, 16);
            URL url = new URL("http://127.0.0.1:8789/transcribe");
            conn = (HttpURLConnection) url.openConnection();
            conn.setConnectTimeout(1500);
            conn.setReadTimeout(4000);
            conn.setRequestMethod("POST");
            conn.setRequestProperty("Content-Type", "audio/wav");
            conn.setDoOutput(true);
            try (OutputStream os = conn.getOutputStream()) {
                os.write(wav);
            }
            if (conn.getResponseCode() == 200) {
                ByteArrayOutputStream respBuf = new ByteArrayOutputStream();
                try (InputStream is = conn.getInputStream()) {
                    byte[] tmp = new byte[1024];
                    int n;
                    while ((n = is.read(tmp)) > 0) respBuf.write(tmp, 0, n);
                }
                JSONObject json = new JSONObject(respBuf.toString(StandardCharsets.UTF_8.name()));
                return json.optString("text", "").trim();
            }
        } catch (Exception ignored) {
        } finally {
            if (conn != null) conn.disconnect();
        }
        return null;
    }

    @PluginMethod
    public void cancelRecording(PluginCall call) {
        synchronized (recordLifecycleLock) {
            isRecording = false;
            isStreaming = false;
            try {
                if (streamThread != null) {
                    streamThread.interrupt();
                    streamThread = null;
                }
                AudioRecord ar = audioRecord;
                if (ar != null) {
                    try { ar.stop(); } catch (Exception ignored) {}
                }
                if (recordThread != null) {
                    recordThread.join(600);
                    recordThread = null;
                }
                if (ar != null) {
                    try { ar.release(); } catch (Exception ignored) {}
                }
                audioRecord = null;
                synchronized (pcmLock) {
                    pcmBuffer = null;
                }
            } catch (Exception ignored) {
            }
        }
        JSObject ret = new JSObject();
        ret.put("cancelled", true);
        call.resolve(ret);
    }

    @PluginMethod
    public void stopRecording(PluginCall call) {
        byte[] pcm;
        long durationMs;
        synchronized (recordLifecycleLock) {
            if (!isRecording) {
                call.reject("当前未在录音");
                return;
            }
            isRecording = false;
            isStreaming = false;
            durationMs = System.currentTimeMillis() - recordStartMs;
            try {
                if (streamThread != null) {
                    streamThread.interrupt();
                    streamThread = null;
                }
                AudioRecord ar = audioRecord;
                if (ar != null) {
                    try { ar.stop(); } catch (Exception ignored) {}
                }
                if (recordThread != null) {
                    recordThread.join(800);
                    recordThread = null;
                }
                if (ar != null) {
                    try { ar.release(); } catch (Exception ignored) {}
                }
                audioRecord = null;
                synchronized (pcmLock) {
                    pcm = pcmBuffer != null ? pcmBuffer.toByteArray() : new byte[0];
                    pcmBuffer = null;
                }
            } catch (Exception e) {
                call.reject("停止录音失败: " + e.getMessage());
                return;
            }
        }
        try {
            byte[] wav = wrapPcmAsWav(pcm, SAMPLE_RATE, 1, 16);
            String b64 = Base64.encodeToString(wav, Base64.NO_WRAP);
            JSObject ret = new JSObject();
            ret.put("audioBase64", b64);
            ret.put("durationMs", durationMs);
            call.resolve(ret);
        } catch (Exception e) {
            call.reject("停止录音失败: " + e.getMessage());
        }
    }

    private byte[] wrapPcmAsWav(byte[] pcm, int sampleRate, int channels, int bitsPerSample) {
        int byteRate = sampleRate * channels * bitsPerSample / 8;
        int blockAlign = channels * bitsPerSample / 8;
        int dataSize = pcm.length;
        ByteBuffer header = ByteBuffer.allocate(44).order(ByteOrder.LITTLE_ENDIAN);
        header.put(new byte[]{'R', 'I', 'F', 'F'});
        header.putInt(36 + dataSize);
        header.put(new byte[]{'W', 'A', 'V', 'E'});
        header.put(new byte[]{'f', 'm', 't', ' '});
        header.putInt(16);
        header.putShort((short) 1);
        header.putShort((short) channels);
        header.putInt(sampleRate);
        header.putInt(byteRate);
        header.putShort((short) blockAlign);
        header.putShort((short) bitsPerSample);
        header.put(new byte[]{'d', 'a', 't', 'a'});
        header.putInt(dataSize);

        byte[] wav = new byte[44 + dataSize];
        System.arraycopy(header.array(), 0, wav, 0, 44);
        System.arraycopy(pcm, 0, wav, 44, dataSize);
        return wav;
    }
}
