package com.kalicode.mobile.bridge;

import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.bluetooth.BluetoothAdapter;
import android.content.ClipData;
import android.content.ClipboardManager;
import android.content.ContentResolver;
import android.content.ContentValues;
import android.content.Context;
import android.content.Intent;
import android.database.Cursor;
import android.graphics.Bitmap;
import android.graphics.BitmapFactory;
import android.location.Address;
import android.location.Geocoder;
import android.location.Location;
import android.location.LocationListener;
import android.location.LocationManager;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.provider.AlarmClock;
import android.provider.CalendarContract;
import android.provider.ContactsContract;
import android.provider.MediaStore;
import android.provider.Telephony;
import android.speech.tts.TextToSpeech;
import android.util.Base64;
import android.webkit.MimeTypeMap;
import android.widget.Toast;

import androidx.core.app.NotificationCompat;
import androidx.core.content.FileProvider;

import com.kalicode.common.LoopbackHttpServer;
import com.kalicode.common.LoopbackHttpServer.Request;
import com.kalicode.common.LoopbackHttpServer.Response;
import com.kalicode.mobile.KaliBridgePlugin;
import com.kalicode.mobile.MainActivity;
import com.kalicode.mobile.R;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.Locale;
import java.util.TimeZone;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicReference;

/**
 * Unified KaliCode Android Bridge Server (127.0.0.1:8790)
 * Single in-app bridge combining Android native SDK capabilities (Accessibility,
 * NotificationListener, Clipboard, Calendar, Contacts, SMS, TTS/Toast, Intent/Share)
 * with persistent root shell operations (screencap, logcat, pm/am/dumpsys, storage bridge).
 */
public class KaliBridgeHttpServer {
    public static final int PORT = 8790;
    private static final String MCP_ALERT_CHANNEL = "kalicode_mcp_alerts";
    private static final long START_TIME = System.currentTimeMillis();

    private static volatile KaliBridgeHttpServer instance = null;
    private static final AtomicInteger notifyIdSeq = new AtomicInteger(9000);
    private static volatile boolean autoBootstrapAttempted = false;

    private final Context appContext;
    private final Handler mainHandler = new Handler(Looper.getMainLooper());
    private LoopbackHttpServer server;
    private volatile String cachedToken = "";
    private volatile long lastTokenFetchMs = 0;

    private volatile TextToSpeech tts = null;
    private volatile boolean ttsReady = false;
    private volatile long geocoderBackoffUntilMs = 0;

    private KaliBridgeHttpServer(Context ctx) {
        this.appContext = ctx.getApplicationContext();
    }

    public static synchronized void ensureStarted(Context ctx) {
        if (ctx == null) return;
        if (instance == null) {
            instance = new KaliBridgeHttpServer(ctx);
        }
        instance.startIfNeeded();
    }

    public static boolean isRunning() {
        return instance != null && instance.server != null && instance.server.isRunning();
    }

    private synchronized void startIfNeeded() {
        if (server == null || !server.isRunning()) {
            try {
                server = new LoopbackHttpServer(PORT, this::route, this::verifyToken);
                server.start();
            } catch (Exception ignored) {
            }
        }
        if (!autoBootstrapAttempted) {
            autoBootstrapAttempted = true;
            new Thread(() -> {
                try {
                    if (RootShellSession.getInstance().isRootAvailable()) {
                        RootBridgeHandlers.handleBootstrap();
                    }
                } catch (Exception ignored) {
                }
            }, "kalicode-bridge-bootstrap").start();
        }
    }

    private String fetchTokenFromDaemon(boolean force) {
        long now = System.currentTimeMillis();
        if (!force && !cachedToken.isEmpty() && (now - lastTokenFetchMs) < 15_000) {
            return cachedToken;
        }
        try {
            URL url = new URL("http://127.0.0.1:8787/api/bootstrap-local");
            HttpURLConnection conn = (HttpURLConnection) url.openConnection();
            conn.setConnectTimeout(1000);
            conn.setReadTimeout(1000);
            conn.setRequestMethod("GET");
            if (conn.getResponseCode() == 200) {
                ByteArrayOutputStream baos = new ByteArrayOutputStream();
                try (InputStream is = conn.getInputStream()) {
                    byte[] buf = new byte[1024];
                    int n;
                    while ((n = is.read(buf)) > 0) baos.write(buf, 0, n);
                }
                JSONObject json = new JSONObject(baos.toString("UTF-8"));
                String tok = json.optString("token", "").trim();
                if (!tok.isEmpty()) {
                    cachedToken = tok;
                    lastTokenFetchMs = now;
                }
            }
            conn.disconnect();
        } catch (Exception ignored) {
        }
        return cachedToken;
    }

    private boolean verifyToken(String bearer) {
        if (bearer == null || bearer.isEmpty()) return false;
        String expected = fetchTokenFromDaemon(false);
        if (expected.isEmpty()) {
            expected = fetchTokenFromDaemon(true);
        }
        if (expected.isEmpty()) return false;
        byte[] a = expected.getBytes(StandardCharsets.UTF_8);
        byte[] b = bearer.getBytes(StandardCharsets.UTF_8);
        if (java.security.MessageDigest.isEqual(a, b)) return true;
        String refreshed = fetchTokenFromDaemon(true);
        if (refreshed.isEmpty()) return false;
        return java.security.MessageDigest.isEqual(
                refreshed.getBytes(StandardCharsets.UTF_8),
                b
        );
    }

    private Response route(Request req) throws Exception {
        String path = req.path;
        JSONObject body = req.jsonBody();

        switch (path) {
            case "/health":
                return handleHealth();
            case "/bootstrap":
                return RootBridgeHandlers.handleBootstrap();
            case "/device/info":
                return RootBridgeHandlers.handleDeviceInfo();
            case "/apps/list":
                return RootBridgeHandlers.handleAppsList(body);
            case "/apps/launch":
            case "/app/launch":
                return handleAppLaunchUnified(body);
            case "/apps/manage":
                return RootBridgeHandlers.handleAppManage(body);
            case "/apk/install":
                return RootBridgeHandlers.handleApkInstall(body);
            case "/logcat/read":
                return RootBridgeHandlers.handleLogcatRead(body);
            case "/screen/capture":
                return RootBridgeHandlers.handleScreenCapture(appContext.getCacheDir(), body);
            case "/ui/tree":
                return handleUiTree(body);
            case "/ui/dump-xml":
                return RootBridgeHandlers.handleUiDumpXml(appContext.getCacheDir());
            case "/ui/tap":
                return handleUiTap(body);
            case "/ui/input":
                return handleUiInput(body);
            case "/ui/swipe":
                return handleUiSwipe(body);
            case "/ui/scroll-find":
                return handleUiScrollFind(body);
            case "/ui/wait":
                return handleUiWait(body);
            case "/ui/keyevent":
                return handleUiKeyevent(body);
            case "/location/get":
                return handleLocationGet(body);
            case "/photos/query":
                return handlePhotosQuery(body);
            case "/screen/power":
                return RootBridgeHandlers.handleScreenPower(body);
            case "/shell/exec":
                return RootBridgeHandlers.handleShellExec(body);
            case "/intent/send":
                return RootBridgeHandlers.handleIntentSend(body);
            case "/app/return-session":
                return handleReturnToSession(body);
            case "/storage/list":
                return RootBridgeHandlers.handleStorageList(body);
            case "/storage/read":
                return RootBridgeHandlers.handleStorageRead(body);
            case "/storage/write":
                return RootBridgeHandlers.handleStorageWrite(body);
            case "/system/settings":
                return handleSystemSettingsUnified(body);
            case "/media/control":
                return RootBridgeHandlers.handleMediaControl(body);
            case "/clipboard":
                return "POST".equals(req.method) ? handleClipboardWrite(body) : handleClipboardRead();
            case "/notifications/list":
                return handleNotificationsList(body);
            case "/notifications/action":
                return handleNotificationsAction(body);
            case "/notify/send":
                return handleNotifySend(body);
            case "/feedback/toast-tts":
                return handleToastTts(body);
            case "/share":
                return handleShare(body);
            case "/calendar/list":
                return handleCalendarList(body);
            case "/calendar/create":
                return handleCalendarCreate(body);
            case "/contacts/search":
                return handleContactsSearch(body);
            case "/sms/list":
                return handleSmsList(body);
            case "/alarm/set":
                return handleAlarmSet(body);
            case "/message/draft":
                return handleDraftMessage(body);
            default:
                return Response.error(404, "Unknown Android Bridge endpoint: " + path);
        }
    }

    // ===================== /health =====================
    private Response handleHealth() throws Exception {
        boolean rootOk = RootShellSession.getInstance().isRootAvailable();
        int[] wh = rootOk ? RootBridgeHandlers.getScreenSize() : new int[]{1440, 3120};
        JSONObject o = new JSONObject();
        o.put("ok", true);
        o.put("role", "kalicode-android-bridge");
        o.put("rootAvailable", rootOk);
        o.put("accessibilityConnected", KaliAccessibilityService.isConnected());
        o.put("notificationConnected", KaliNotificationService.isConnected());
        o.put("foregroundPackage", KaliAccessibilityService.getLastForegroundPackage());
        o.put("model", Build.MODEL);
        o.put("androidVersion", Build.VERSION.RELEASE);
        o.put("sdkInt", Build.VERSION.SDK_INT);
        o.put("romVersion", rootOk ? RootBridgeHandlers.getProp("ro.oxygen.version", Build.DISPLAY) : Build.DISPLAY);
        o.put("screenWidth", wh[0]);
        o.put("screenHeight", wh[1]);
        o.put("uptimeMs", System.currentTimeMillis() - START_TIME);
        return Response.ok(o);
    }

    // ===================== /ui/* =====================
    private KaliAccessibilityService requireAccessibility() {
        return KaliAccessibilityService.getInstance();
    }

    private Response handleUiTree(JSONObject body) throws Exception {
        KaliAccessibilityService acc = requireAccessibility();
        if (acc == null) return Response.error(503, "KaliAccessibilityService is not connected");
        int maxNodes = body.optInt("maxNodes", 100);
        return Response.ok(acc.capturePrunedTree(maxNodes));
    }

    private Response handleUiTap(JSONObject body) throws Exception {
        KaliAccessibilityService acc = requireAccessibility();
        if (acc != null) {
            JSONObject res = acc.tap(body);
            if (res.optBoolean("ok", false)) return Response.ok(res);
            // If accessibility gesture was cancelled but coordinates were resolved (from nodeId/text/resId or explicit x/y),
            // automatically fall back to Root input tap for reliability.
            if (res.has("x") && res.has("y")) {
                int rx = res.optInt("x", -1);
                int ry = res.optInt("y", -1);
                if (rx >= 0 && ry >= 0 && RootShellSession.getInstance().isRootAvailable()) {
                    JSONObject fbBody = new JSONObject();
                    fbBody.put("x", rx);
                    fbBody.put("y", ry);
                    fbBody.put("normalized", false);
                    String mode = body.optString("mode", "click").trim().toLowerCase(Locale.ROOT);
                    fbBody.put("longPress", "longclick".equals(mode) || "long".equals(mode));
                    fbBody.put("mode", mode);
                    Response fb = RootBridgeHandlers.handleUiTapFallback(fbBody);
                    return fb;
                }
            }
            if (body.has("x") && body.has("y")) {
                return RootBridgeHandlers.handleUiTapFallback(body);
            }
            return Response.ok(res);
        }
        if (body.has("x") && body.has("y")) {
            return RootBridgeHandlers.handleUiTapFallback(body);
        }
        return Response.error(503, "KaliAccessibilityService is not connected");
    }

    private Response handleUiInput(JSONObject body) throws Exception {
        KaliAccessibilityService acc = requireAccessibility();
        if (acc == null) return Response.error(503, "KaliAccessibilityService is not connected");
        return Response.ok(acc.inputText(body));
    }

    private Response handleUiSwipe(JSONObject body) throws Exception {
        KaliAccessibilityService acc = requireAccessibility();
        if (acc != null) {
            return Response.ok(acc.swipe(body));
        }
        if (!body.optString("scrollUntilText", "").trim().isEmpty()) {
            return Response.error(503, "KaliAccessibilityService is required for scrollUntilText");
        }
        return RootBridgeHandlers.handleUiSwipeFallback(body);
    }

    private Response handleUiWait(JSONObject body) throws Exception {
        KaliAccessibilityService acc = requireAccessibility();
        if (acc == null) return Response.error(503, "KaliAccessibilityService is not connected");
        return Response.ok(acc.waitFor(body));
    }

    private Response handleUiScrollFind(JSONObject body) throws Exception {
        KaliAccessibilityService acc = requireAccessibility();
        if (acc == null) return Response.error(503, "KaliAccessibilityService is not connected");
        return Response.ok(acc.scrollFind(body));
    }

    private Response handleUiKeyevent(JSONObject body) throws Exception {
        String key = body.optString("key", "").trim().toLowerCase(Locale.ROOT);
        if (key.equals("notifications") || key.equals("quick_settings") || key.equals("power_dialog") || key.equals("lock")) {
            KaliAccessibilityService acc = requireAccessibility();
            if (acc == null) return Response.error(503, "KaliAccessibilityService is not connected");
            boolean ok = acc.performNamedGlobalAction(key);
            JSONObject o = new JSONObject();
            o.put("ok", ok);
            o.put("key", key);
            return Response.ok(o);
        }
        return RootBridgeHandlers.handleUiKeyeventRoot(body);
    }

    private Response handleAppLaunchUnified(JSONObject body) throws Exception {
        try {
            if (RootShellSession.getInstance().isRootAvailable()) {
                return RootBridgeHandlers.handleAppLaunchRoot(body);
            }
        } catch (Exception ignored) {
        }
        return handleAppLaunch(body);
    }

    // ===================== /clipboard =====================
    private Response handleClipboardRead() throws Exception {
        CountDownLatch latch = new CountDownLatch(1);
        AtomicReference<String> textRef = new AtomicReference<>("");
        AtomicReference<String> uriRef = new AtomicReference<>("");
        AtomicReference<String> errRef = new AtomicReference<>(null);

        mainHandler.post(() -> {
            try {
                ClipboardManager cm = (ClipboardManager) appContext.getSystemService(Context.CLIPBOARD_SERVICE);
                if (cm != null && cm.hasPrimaryClip()) {
                    ClipData clip = cm.getPrimaryClip();
                    if (clip != null && clip.getItemCount() > 0) {
                        ClipData.Item item = clip.getItemAt(0);
                        CharSequence cs = item.coerceToText(appContext);
                        if (cs != null) textRef.set(cs.toString());
                        if (item.getUri() != null) uriRef.set(item.getUri().toString());
                    }
                }
            } catch (Exception e) {
                errRef.set(e.getMessage());
            } finally {
                latch.countDown();
            }
        });
        latch.await(3, TimeUnit.SECONDS);

        if (errRef.get() != null) return Response.error(500, errRef.get());
        JSONObject o = new JSONObject();
        o.put("ok", true);
        o.put("text", textRef.get());
        if (!uriRef.get().isEmpty()) o.put("uri", uriRef.get());
        return Response.ok(o);
    }

    private Response handleClipboardWrite(JSONObject body) throws Exception {
        String text = body.optString("text", "");
        String label = body.optString("label", "kalicode");
        CountDownLatch latch = new CountDownLatch(1);
        AtomicReference<String> errRef = new AtomicReference<>(null);

        mainHandler.post(() -> {
            try {
                ClipboardManager cm = (ClipboardManager) appContext.getSystemService(Context.CLIPBOARD_SERVICE);
                if (cm != null) {
                    cm.setPrimaryClip(ClipData.newPlainText(label, text));
                }
            } catch (Exception e) {
                errRef.set(e.getMessage());
            } finally {
                latch.countDown();
            }
        });
        latch.await(3, TimeUnit.SECONDS);

        if (errRef.get() != null) return Response.error(500, errRef.get());
        JSONObject o = new JSONObject();
        o.put("ok", true);
        o.put("length", text.length());
        return Response.ok(o);
    }

    // ===================== /notifications/* =====================
    private Response handleNotificationsList(JSONObject body) throws Exception {
        KaliNotificationService svc = KaliNotificationService.getInstance();
        if (svc == null) return Response.error(503, "KaliNotificationService is not connected");
        String pkg = body.optString("packageName", "").trim();
        int limit = body.optInt("limit", 30);
        return Response.ok(svc.listActiveNotifications(pkg, limit));
    }

    private Response handleNotificationsAction(JSONObject body) throws Exception {
        KaliNotificationService svc = KaliNotificationService.getInstance();
        if (svc == null) return Response.error(503, "KaliNotificationService is not connected");
        String key = body.optString("key", "").trim();
        String action = body.optString("action", "dismiss").trim();
        String replyText = body.optString("replyText", "");
        int actionIndex = body.optInt("actionIndex", -1);
        return Response.ok(svc.performNotificationAction(key, action, replyText, actionIndex));
    }

    // ===================== /notify/send =====================
    private Response handleNotifySend(JSONObject body) throws Exception {
        String title = body.optString("title", "KaliCode");
        String text = body.optString("text", "");
        String uri = body.optString("uri", "").trim();

        NotificationManager nm = (NotificationManager) appContext.getSystemService(Context.NOTIFICATION_SERVICE);
        if (nm == null) return Response.error(500, "NotificationManager unavailable");

        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            NotificationChannel ch = new NotificationChannel(
                    MCP_ALERT_CHANNEL,
                    "KaliCode 任务提醒",
                    NotificationManager.IMPORTANCE_HIGH
            );
            nm.createNotificationChannel(ch);
        }

        Intent targetIntent;
        if (!uri.isEmpty()) {
            targetIntent = new Intent(Intent.ACTION_VIEW, Uri.parse(uri));
            targetIntent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
        } else {
            targetIntent = new Intent(appContext, MainActivity.class);
            targetIntent.setFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP | Intent.FLAG_ACTIVITY_CLEAR_TOP);
        }

        int piFlags = PendingIntent.FLAG_UPDATE_CURRENT | (Build.VERSION.SDK_INT >= 23 ? PendingIntent.FLAG_IMMUTABLE : 0);
        int id = notifyIdSeq.incrementAndGet();
        PendingIntent pi = PendingIntent.getActivity(appContext, id, targetIntent, piFlags);

        NotificationCompat.Builder b = new NotificationCompat.Builder(appContext, MCP_ALERT_CHANNEL)
                .setSmallIcon(R.mipmap.ic_launcher)
                .setContentTitle(title)
                .setContentText(text)
                .setStyle(new NotificationCompat.BigTextStyle().bigText(text))
                .setContentIntent(pi)
                .setAutoCancel(true)
                .setPriority(NotificationCompat.PRIORITY_HIGH);

        nm.notify(id, b.build());
        JSONObject o = new JSONObject();
        o.put("ok", true);
        o.put("notificationId", id);
        return Response.ok(o);
    }

    // ===================== /feedback/toast-tts =====================
    private Response handleToastTts(JSONObject body) throws Exception {
        String toastText = body.optString("toast", "").trim();
        String speakText = body.optString("speak", "").trim();
        float rate = (float) body.optDouble("speechRate", 1.05);
        boolean interrupt = body.optBoolean("interrupt", true);

        if (!toastText.isEmpty()) {
            mainHandler.post(() -> Toast.makeText(appContext, toastText, Toast.LENGTH_LONG).show());
        }

        boolean spoke = false;
        if (!speakText.isEmpty()) {
            ensureTtsInitialized();
            if (tts != null && ttsReady) {
                tts.setSpeechRate(Math.max(0.5f, Math.min(2.0f, rate)));
                int queueMode = interrupt ? TextToSpeech.QUEUE_FLUSH : TextToSpeech.QUEUE_ADD;
                tts.speak(speakText, queueMode, null, "kalicode_" + System.currentTimeMillis());
                spoke = true;
            }
        }

        JSONObject o = new JSONObject();
        o.put("ok", true);
        o.put("toastShown", !toastText.isEmpty());
        o.put("ttsSpoken", spoke);
        return Response.ok(o);
    }

    private synchronized void ensureTtsInitialized() {
        if (tts != null && ttsReady) return;
        if (tts != null) {
            try { tts.shutdown(); } catch (Exception ignored) {}
            tts = null;
            ttsReady = false;
        }
        CountDownLatch latch = new CountDownLatch(1);
        mainHandler.post(() -> {
            tts = new TextToSpeech(appContext, status -> {
                if (status == TextToSpeech.SUCCESS && tts != null) {
                    int r = tts.setLanguage(Locale.SIMPLIFIED_CHINESE);
                    if (r == TextToSpeech.LANG_MISSING_DATA || r == TextToSpeech.LANG_NOT_SUPPORTED) {
                        tts.setLanguage(Locale.getDefault());
                    }
                    ttsReady = true;
                } else {
                    if (tts != null) {
                        try { tts.shutdown(); } catch (Exception ignored) {}
                        tts = null;
                    }
                    ttsReady = false;
                }
                latch.countDown();
            });
        });
        try {
            latch.await(3, TimeUnit.SECONDS);
        } catch (InterruptedException ignored) {
        }
    }

    // ===================== /app/launch =====================
    private Response handleAppLaunch(JSONObject body) throws Exception {
        String pkg = body.optString("packageName", "").trim();
        String uri = body.optString("uri", "").trim();
        String action = body.optString("action", "").trim();

        Intent intent;
        if (!uri.isEmpty() || !action.isEmpty()) {
            intent = new Intent(action.isEmpty() ? Intent.ACTION_VIEW : action);
            if (!uri.isEmpty()) intent.setData(Uri.parse(uri));
            if (!pkg.isEmpty()) intent.setPackage(pkg);
        } else if (!pkg.isEmpty()) {
            intent = appContext.getPackageManager().getLaunchIntentForPackage(pkg);
            if (intent == null) return Response.error(404, "No launch intent for package: " + pkg);
        } else {
            return Response.error(400, "packageName or uri required");
        }
        intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
        appContext.startActivity(intent);

        JSONObject o = new JSONObject();
        o.put("ok", true);
        o.put("channel", "A");
        return Response.ok(o);
    }

    // ===================== /share =====================
    private Response handleShare(JSONObject body) throws Exception {
        String text = body.optString("text", "");
        String subject = body.optString("subject", "");
        String filePath = body.optString("filePath", "").trim();
        String mimeType = body.optString("mimeType", "").trim();
        String targetPackage = body.optString("targetPackage", "").trim();

        Intent send = new Intent(Intent.ACTION_SEND);
        if (!filePath.isEmpty()) {
            File f = new File(filePath);
            if (!f.exists() || !f.isFile()) {
                return Response.error(404, "Share file not found on Android storage: " + filePath);
            }
            Uri contentUri = FileProvider.getUriForFile(appContext, appContext.getPackageName() + ".fileprovider", f);
            if (mimeType.isEmpty()) {
                String ext = MimeTypeMap.getFileExtensionFromUrl(f.getName());
                mimeType = ext != null ? MimeTypeMap.getSingleton().getMimeTypeFromExtension(ext.toLowerCase(Locale.ROOT)) : null;
                if (mimeType == null || mimeType.isEmpty()) mimeType = "*/*";
            }
            send.setType(mimeType);
            send.putExtra(Intent.EXTRA_STREAM, contentUri);
            send.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
            if (!text.isEmpty()) send.putExtra(Intent.EXTRA_TEXT, text);
        } else {
            send.setType(mimeType.isEmpty() ? "text/plain" : mimeType);
            send.putExtra(Intent.EXTRA_TEXT, text);
        }
        if (!subject.isEmpty()) send.putExtra(Intent.EXTRA_SUBJECT, subject);
        if (!targetPackage.isEmpty()) send.setPackage(targetPackage);

        Intent launch = targetPackage.isEmpty() ? Intent.createChooser(send, "分享内容") : send;
        launch.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
        appContext.startActivity(launch);

        JSONObject o = new JSONObject();
        o.put("ok", true);
        return Response.ok(o);
    }

    // ===================== /calendar/* =====================
    private Response handleCalendarList(JSONObject body) throws Exception {
        long now = System.currentTimeMillis();
        long startMs = body.optLong("startMs", now - 24L * 3600 * 1000);
        long endMs = body.optLong("endMs", now + 14L * 24 * 3600 * 1000);
        int limit = Math.max(1, Math.min(100, body.optInt("limit", 40)));

        ContentResolver cr = appContext.getContentResolver();
        Uri.Builder builder = CalendarContract.Instances.CONTENT_URI.buildUpon();
        android.content.ContentUris.appendId(builder, startMs);
        android.content.ContentUris.appendId(builder, endMs);

        String[] proj = new String[]{
                CalendarContract.Instances.EVENT_ID,
                CalendarContract.Instances.TITLE,
                CalendarContract.Instances.BEGIN,
                CalendarContract.Instances.END,
                CalendarContract.Instances.EVENT_LOCATION,
                CalendarContract.Instances.DESCRIPTION,
                CalendarContract.Instances.ALL_DAY
        };

        JSONArray arr = new JSONArray();
        try (Cursor c = cr.query(builder.build(), proj, null, null, CalendarContract.Instances.BEGIN + " ASC")) {
            if (c != null) {
                while (c.moveToNext() && arr.length() < limit) {
                    JSONObject item = new JSONObject();
                    item.put("eventId", c.getLong(0));
                    item.put("title", safeStr(c.getString(1)));
                    item.put("startMs", c.getLong(2));
                    item.put("endMs", c.getLong(3));
                    item.put("location", safeStr(c.getString(4)));
                    item.put("description", safeStr(c.getString(5)));
                    item.put("allDay", c.getInt(6) == 1);
                    arr.put(item);
                }
            }
        }

        JSONObject o = new JSONObject();
        o.put("ok", true);
        o.put("count", arr.length());
        o.put("events", arr);
        return Response.ok(o);
    }

    private Response handleCalendarCreate(JSONObject body) throws Exception {
        String title = body.optString("title", "").trim();
        long startMs = body.optLong("startMs", 0);
        long endMs = body.optLong("endMs", startMs + 3600_000L);
        String location = body.optString("location", "");
        String description = body.optString("description", "");
        boolean allDay = body.optBoolean("allDay", false);

        if (title.isEmpty() || startMs <= 0) {
            return Response.error(400, "title and startMs are required");
        }
        if (endMs <= startMs) {
            return Response.error(400, "endMs must be greater than startMs");
        }

        ContentResolver cr = appContext.getContentResolver();
        long calId = findPrimaryCalendarId(cr);
        if (calId < 0) {
            // Fallback: open Calendar insert Intent if no local calendar account exists
            Intent intent = new Intent(Intent.ACTION_INSERT)
                    .setData(CalendarContract.Events.CONTENT_URI)
                    .putExtra(CalendarContract.EXTRA_EVENT_BEGIN_TIME, startMs)
                    .putExtra(CalendarContract.EXTRA_EVENT_END_TIME, endMs)
                    .putExtra(CalendarContract.Events.TITLE, title)
                    .putExtra(CalendarContract.Events.DESCRIPTION, description)
                    .putExtra(CalendarContract.Events.EVENT_LOCATION, location)
                    .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            appContext.startActivity(intent);
            JSONObject o = new JSONObject();
            o.put("ok", true);
            o.put("mode", "intent_fallback");
            return Response.ok(o);
        }

        ContentValues values = new ContentValues();
        values.put(CalendarContract.Events.DTSTART, startMs);
        values.put(CalendarContract.Events.DTEND, endMs);
        values.put(CalendarContract.Events.TITLE, title);
        values.put(CalendarContract.Events.DESCRIPTION, description);
        values.put(CalendarContract.Events.EVENT_LOCATION, location);
        values.put(CalendarContract.Events.CALENDAR_ID, calId);
        values.put(CalendarContract.Events.ALL_DAY, allDay ? 1 : 0);
        values.put(CalendarContract.Events.EVENT_TIMEZONE, TimeZone.getDefault().getID());

        Uri inserted = cr.insert(CalendarContract.Events.CONTENT_URI, values);
        JSONObject o = new JSONObject();
        o.put("ok", inserted != null);
        o.put("calendarId", calId);
        o.put("eventUri", inserted != null ? inserted.toString() : "");
        return Response.ok(o);
    }

    private long findPrimaryCalendarId(ContentResolver cr) {
        String[] proj = new String[]{CalendarContract.Calendars._ID, CalendarContract.Calendars.IS_PRIMARY};
        try (Cursor c = cr.query(CalendarContract.Calendars.CONTENT_URI, proj, CalendarContract.Calendars.VISIBLE + "=1", null, null)) {
            if (c != null) {
                long first = -1;
                while (c.moveToNext()) {
                    long id = c.getLong(0);
                    if (first < 0) first = id;
                    if (c.getInt(1) == 1) return id;
                }
                return first;
            }
        } catch (Exception ignored) {
        }
        return -1;
    }

    // ===================== /contacts/search =====================
    private Response handleContactsSearch(JSONObject body) throws Exception {
        String query = body.optString("query", "").trim();
        int limit = Math.max(1, Math.min(80, body.optInt("limit", 25)));

        ContentResolver cr = appContext.getContentResolver();
        String[] proj = new String[]{
                ContactsContract.CommonDataKinds.Phone.DISPLAY_NAME,
                ContactsContract.CommonDataKinds.Phone.NUMBER
        };
        String sel = null;
        String[] selArgs = null;
        if (!query.isEmpty()) {
            sel = ContactsContract.CommonDataKinds.Phone.DISPLAY_NAME + " LIKE ? OR "
                    + ContactsContract.CommonDataKinds.Phone.NUMBER + " LIKE ?";
            selArgs = new String[]{"%" + query + "%", "%" + query + "%"};
        }

        JSONArray arr = new JSONArray();
        try (Cursor c = cr.query(
                ContactsContract.CommonDataKinds.Phone.CONTENT_URI,
                proj, sel, selArgs,
                ContactsContract.CommonDataKinds.Phone.DISPLAY_NAME + " ASC"
        )) {
            if (c != null) {
                while (c.moveToNext() && arr.length() < limit) {
                    JSONObject item = new JSONObject();
                    item.put("name", safeStr(c.getString(0)));
                    item.put("phone", safeStr(c.getString(1)));
                    arr.put(item);
                }
            }
        }

        JSONObject o = new JSONObject();
        o.put("ok", true);
        o.put("count", arr.length());
        o.put("contacts", arr);
        return Response.ok(o);
    }

    // ===================== /sms/list =====================
    private Response handleSmsList(JSONObject body) throws Exception {
        int limit = Math.max(1, Math.min(100, body.optInt("limit", 20)));
        String sender = body.optString("sender", "").trim().toLowerCase(Locale.ROOT);
        String query = body.optString("query", "").trim().toLowerCase(Locale.ROOT);

        ContentResolver cr = appContext.getContentResolver();
        String[] proj = new String[]{"_id", "address", "body", "date", "type"};
        JSONArray arr = new JSONArray();
        try (Cursor c = cr.query(Telephony.Sms.CONTENT_URI, proj, null, null, "date DESC")) {
            if (c != null) {
                while (c.moveToNext() && arr.length() < limit) {
                    String addr = safeStr(c.getString(1));
                    String msg = safeStr(c.getString(2));
                    if (!sender.isEmpty() && !addr.toLowerCase(Locale.ROOT).contains(sender)) continue;
                    if (!query.isEmpty() && !msg.toLowerCase(Locale.ROOT).contains(query)) continue;
                    JSONObject item = new JSONObject();
                    item.put("id", c.getLong(0));
                    item.put("address", addr);
                    item.put("body", msg);
                    item.put("dateMs", c.getLong(3));
                    item.put("type", c.getInt(4) == 1 ? "inbox" : c.getInt(4) == 2 ? "sent" : String.valueOf(c.getInt(4)));
                    arr.put(item);
                }
            }
        }

        JSONObject o = new JSONObject();
        o.put("ok", true);
        o.put("count", arr.length());
        o.put("messages", arr);
        return Response.ok(o);
    }

    // ===================== /alarm/set =====================
    private Response handleAlarmSet(JSONObject body) throws Exception {
        String kind = body.optString("kind", "alarm").trim().toLowerCase(Locale.ROOT);
        String message = body.optString("message", "KaliCode 提醒");
        boolean skipUi = body.optBoolean("skipUi", true);

        Intent intent;
        if ("timer".equals(kind)) {
            int seconds = body.has("seconds") ? body.optInt("seconds", -1) : 60;
            if (seconds < 1) {
                return Response.error(400, "Valid seconds (>= 1) required for timer");
            }
            intent = new Intent(AlarmClock.ACTION_SET_TIMER)
                    .putExtra(AlarmClock.EXTRA_LENGTH, seconds)
                    .putExtra(AlarmClock.EXTRA_MESSAGE, message)
                    .putExtra(AlarmClock.EXTRA_SKIP_UI, skipUi);
        } else {
            int hour = body.optInt("hour", -1);
            int minute = body.optInt("minute", -1);
            if (hour < 0 || hour > 23 || minute < 0 || minute > 59) {
                return Response.error(400, "Valid hour (0-23) and minute (0-59) required for alarm");
            }
            intent = new Intent(AlarmClock.ACTION_SET_ALARM)
                    .putExtra(AlarmClock.EXTRA_HOUR, hour)
                    .putExtra(AlarmClock.EXTRA_MINUTES, minute)
                    .putExtra(AlarmClock.EXTRA_MESSAGE, message)
                    .putExtra(AlarmClock.EXTRA_SKIP_UI, skipUi);
        }
        intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
        appContext.startActivity(intent);

        JSONObject o = new JSONObject();
        o.put("ok", true);
        o.put("kind", kind);
        return Response.ok(o);
    }

    // ===================== /message/draft =====================
    private Response handleDraftMessage(JSONObject body) throws Exception {
        String channel = body.optString("channel", "sms").trim().toLowerCase(Locale.ROOT);
        String to = body.optString("to", "").trim();
        String subject = body.optString("subject", "");
        String text = body.optString("body", "");

        Intent intent;
        if ("email".equals(channel) || "mailto".equals(channel)) {
            intent = new Intent(Intent.ACTION_SENDTO, Uri.parse("mailto:" + Uri.encode(to)));
            intent.putExtra(Intent.EXTRA_SUBJECT, subject);
            intent.putExtra(Intent.EXTRA_TEXT, text);
        } else {
            intent = new Intent(Intent.ACTION_SENDTO, Uri.parse("smsto:" + Uri.encode(to)));
            intent.putExtra("sms_body", text);
        }
        intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
        appContext.startActivity(intent);
        try {
            Thread.sleep(300);
        } catch (InterruptedException ignored) {
        }

        JSONObject o = new JSONObject();
        o.put("ok", true);
        o.put("channel", channel);
        if (RootShellSession.getInstance().isRootAvailable()) {
            try {
                o.put("foreground", RootBridgeHandlers.getForegroundInfo());
            } catch (Exception ignored) {
            }
        }
        return Response.ok(o);
    }

    // ===================== /location/get =====================
    @SuppressWarnings("MissingPermission")
    private Response handleLocationGet(JSONObject body) throws Exception {
        boolean fresh = body.optBoolean("fresh", false);
        boolean geocode = body.optBoolean("geocode", true);
        long timeoutMs = Math.max(1500, Math.min(20_000, body.optLong("timeoutMs", 8000)));

        LocationManager lm = (LocationManager) appContext.getSystemService(Context.LOCATION_SERVICE);
        Location chosen = null;
        String source = "unknown";

        if (lm != null && fresh) {
            final CountDownLatch latch = new CountDownLatch(1);
            final AtomicReference<Location> freshLoc = new AtomicReference<>(null);
            final java.util.List<String> providers = new java.util.ArrayList<>();
            try {
                if (lm.isProviderEnabled(LocationManager.GPS_PROVIDER)) providers.add(LocationManager.GPS_PROVIDER);
                if (lm.isProviderEnabled(LocationManager.NETWORK_PROVIDER)) providers.add(LocationManager.NETWORK_PROVIDER);
                try {
                    if (lm.getAllProviders().contains("fused") && lm.isProviderEnabled("fused")) {
                        providers.add("fused");
                    }
                } catch (Exception ignored) {}
            } catch (Exception ignored) {}

            if (!providers.isEmpty()) {
                // Important: use a distinct LocationListener instance per provider!
                // Android LocationManager keys listeners by object identity, so reusing one listener
                // across providers causes the second registration to overwrite the first.
                final java.util.List<LocationListener> listeners = new java.util.ArrayList<>();
                for (int i = 0; i < providers.size(); i++) {
                    listeners.add(new LocationListener() {
                        @Override
                        public void onLocationChanged(Location location) {
                            if (location != null) {
                                freshLoc.compareAndSet(null, location);
                                latch.countDown();
                            }
                        }
                        @Override public void onStatusChanged(String provider, int status, Bundle extras) {}
                        @Override public void onProviderEnabled(String provider) {}
                        @Override public void onProviderDisabled(String provider) {}
                    });
                }

                final CountDownLatch regLatch = new CountDownLatch(1);
                mainHandler.post(() -> {
                    for (int i = 0; i < providers.size(); i++) {
                        try {
                            lm.requestLocationUpdates(providers.get(i), 0L, 0f, listeners.get(i), Looper.getMainLooper());
                        } catch (Exception ignored) {}
                    }
                    regLatch.countDown();
                });
                regLatch.await(1000, TimeUnit.MILLISECONDS);

                latch.await(timeoutMs, TimeUnit.MILLISECONDS);
                mainHandler.post(() -> {
                    for (LocationListener l : listeners) {
                        try { lm.removeUpdates(l); } catch (Exception ignored) {}
                    }
                });
                chosen = freshLoc.get();
                if (chosen != null) source = "location_manager_fresh";
            }
        }

        if (chosen == null && lm != null) {
            try {
                java.util.List<String> allProviders = lm.getProviders(true);
                if (allProviders == null || allProviders.isEmpty()) {
                    allProviders = java.util.Arrays.asList(
                            LocationManager.GPS_PROVIDER,
                            LocationManager.NETWORK_PROVIDER,
                            LocationManager.PASSIVE_PROVIDER
                    );
                }
                for (String p : allProviders) {
                    try {
                        Location cand = lm.getLastKnownLocation(p);
                        if (cand == null) continue;
                        if (chosen == null) {
                            chosen = cand;
                        } else {
                            long timeDelta = cand.getTime() - chosen.getTime();
                            if (timeDelta > 60_000 || (Math.abs(timeDelta) <= 60_000 && cand.getAccuracy() < chosen.getAccuracy())) {
                                chosen = cand;
                            }
                        }
                    } catch (Exception ignored) {}
                }
                if (chosen != null) source = "location_manager_cached";
            } catch (Exception ignored) {}
        }

        JSONObject o = new JSONObject();
        double lat;
        double lon;

        if (chosen != null) {
            lat = chosen.getLatitude();
            lon = chosen.getLongitude();
            o.put("ok", true);
            o.put("latitude", lat);
            o.put("longitude", lon);
            o.put("accuracyMeters", chosen.getAccuracy());
            if (chosen.hasAltitude()) o.put("altitude", chosen.getAltitude());
            o.put("provider", safeStr(chosen.getProvider()));
            o.put("timestampMs", chosen.getTime());
            o.put("ageSeconds", Math.max(0, (System.currentTimeMillis() - chosen.getTime()) / 1000));
            o.put("source", source);
        } else {
            JSONObject fb = RootBridgeHandlers.handleLocationDumpsysFallback();
            if (fb == null) {
                o.put("ok", false);
                o.put("error", "Unable to acquire location (GPS/Network disabled or no cached fix; try enabling Location Services or passing fresh=true outdoors)");
                return Response.ok(o);
            }
            lat = fb.getDouble("latitude");
            lon = fb.getDouble("longitude");
            o = fb;
            o.put("ok", true);
        }

        if (geocode && Geocoder.isPresent() && System.currentTimeMillis() >= geocoderBackoffUntilMs) {
            final double fLat = lat;
            final double fLon = lon;
            final CountDownLatch geoLatch = new CountDownLatch(1);
            final AtomicReference<JSONObject> addrRef = new AtomicReference<>(null);
            final AtomicReference<Boolean> geoFailed = new AtomicReference<>(false);
            Thread geoThread = new Thread(() -> {
                try {
                    Geocoder geocoder = new Geocoder(appContext, Locale.CHINA);
                    java.util.List<Address> addrs = geocoder.getFromLocation(fLat, fLon, 1);
                    if (addrs != null && !addrs.isEmpty()) {
                        Address a = addrs.get(0);
                        JSONObject addr = new JSONObject();
                        if (a.getMaxAddressLineIndex() >= 0) addr.put("formatted", safeStr(a.getAddressLine(0)));
                        if (a.getCountryName() != null) addr.put("country", a.getCountryName());
                        if (a.getAdminArea() != null) addr.put("adminArea", a.getAdminArea());
                        if (a.getLocality() != null) addr.put("locality", a.getLocality());
                        if (a.getSubLocality() != null) addr.put("subLocality", a.getSubLocality());
                        if (a.getThoroughfare() != null) addr.put("thoroughfare", a.getThoroughfare());
                        if (a.getFeatureName() != null) addr.put("featureName", a.getFeatureName());
                        addrRef.set(addr);
                    }
                } catch (Exception ignored) {
                    geoFailed.set(true);
                } finally {
                    geoLatch.countDown();
                }
            }, "kalicode-geocoder");
            geoThread.setDaemon(true);
            geoThread.start();

            boolean finished = geoLatch.await(2200, TimeUnit.MILLISECONDS);
            if (addrRef.get() != null) {
                o.put("address", addrRef.get());
            } else if (!finished || Boolean.TRUE.equals(geoFailed.get())) {
                // Back off unreachable GMS geocoder for 5 minutes so subsequent location calls return immediately
                geocoderBackoffUntilMs = System.currentTimeMillis() + 5 * 60_000L;
            }
        }

        return Response.ok(o);
    }

    // ===================== /photos/query =====================
    private Response handlePhotosQuery(JSONObject body) throws Exception {
        String album = body.optString("album", "").trim().toLowerCase(Locale.ROOT);
        String query = body.optString("query", "").trim().toLowerCase(Locale.ROOT);
        String mediaType = body.optString("mediaType", "image").trim().toLowerCase(Locale.ROOT);
        double sinceHours = body.optDouble("sinceHours", 0);
        int limit = Math.max(1, Math.min(50, body.optInt("limit", 12)));
        int offset = Math.max(0, body.optInt("offset", 0));
        boolean includeThumb = body.optBoolean("includeThumbnail", false);
        int thumbMaxWidth = Math.max(120, Math.min(640, body.optInt("thumbnailMaxWidth", 320)));

        long cutoffSec = sinceHours > 0
                ? (System.currentTimeMillis() - (long) (sinceHours * 3600_000.0)) / 1000L
                : 0L;

        java.util.List<JSONObject> items = new java.util.ArrayList<>();
        ContentResolver cr = appContext.getContentResolver();

        boolean wantImages = "image".equals(mediaType) || "all".equals(mediaType);
        boolean wantVideos = "video".equals(mediaType) || "all".equals(mediaType);

        if (wantImages) {
            queryMediaStoreTable(cr, MediaStore.Images.Media.EXTERNAL_CONTENT_URI, "image", album, query, cutoffSec, items, offset + limit + 20);
        }
        if (wantVideos) {
            queryMediaStoreTable(cr, MediaStore.Video.Media.EXTERNAL_CONTENT_URI, "video", album, query, cutoffSec, items, offset + limit + 20);
        }

        items.sort((a, b) -> Long.compare(b.optLong("dateModifiedMs", 0), a.optLong("dateModifiedMs", 0)));

        JSONArray outArr = new JSONArray();
        int end = Math.min(items.size(), offset + limit);
        int thumbsAttached = 0;
        for (int i = offset; i < end; i++) {
            JSONObject it = items.get(i);
            if (includeThumb && thumbsAttached < 4 && "image".equals(it.optString("mediaType"))) {
                String b64 = encodeImageThumbnailBase64(it.optString("path", ""), thumbMaxWidth, 65);
                if (b64 != null) {
                    it.put("thumbnailBase64", b64);
                    it.put("thumbnailMimeType", "image/jpeg");
                    thumbsAttached++;
                } else {
                    it.put("thumbnailError", "Unable to decode thumbnail from file");
                }
            }
            outArr.put(it);
        }

        JSONObject o = new JSONObject();
        o.put("ok", true);
        o.put("totalMatched", items.size());
        o.put("offset", offset);
        o.put("count", outArr.length());
        o.put("hasMore", items.size() > end);
        o.put("items", outArr);
        return Response.ok(o);
    }

    @SuppressWarnings("deprecation")
    private void queryMediaStoreTable(
            ContentResolver cr,
            Uri uri,
            String kind,
            String albumLower,
            String queryLower,
            long cutoffSec,
            java.util.List<JSONObject> out,
            int maxScan
    ) {
        String[] proj = new String[]{
                MediaStore.MediaColumns._ID,
                MediaStore.MediaColumns.DISPLAY_NAME,
                MediaStore.MediaColumns.DATA,
                MediaStore.MediaColumns.MIME_TYPE,
                MediaStore.MediaColumns.SIZE,
                MediaStore.MediaColumns.WIDTH,
                MediaStore.MediaColumns.HEIGHT,
                MediaStore.MediaColumns.DATE_MODIFIED,
                MediaStore.Images.Media.BUCKET_DISPLAY_NAME,
                MediaStore.Images.Media.DATE_TAKEN
        };
        String selection = cutoffSec > 0 ? (MediaStore.MediaColumns.DATE_MODIFIED + " >= ?") : null;
        String[] selArgs = cutoffSec > 0 ? new String[]{String.valueOf(cutoffSec)} : null;

        try (Cursor c = cr.query(uri, proj, selection, selArgs, MediaStore.MediaColumns.DATE_MODIFIED + " DESC")) {
            if (c == null) return;
            while (c.moveToNext() && out.size() < maxScan) {
                String name = safeStr(c.getString(1));
                String filePath = safeStr(c.getString(2));
                String bucket = safeStr(c.getString(8));
                // Skip stale/ghost MediaStore entries whose underlying file was deleted from disk
                if (filePath.isEmpty()) continue;
                File diskFile = new File(filePath);
                if (!diskFile.exists() || !diskFile.isFile() || diskFile.length() <= 0) {
                    continue;
                }
                if (!albumLower.isEmpty() && !bucket.toLowerCase(Locale.ROOT).contains(albumLower)
                        && !filePath.toLowerCase(Locale.ROOT).contains("/" + albumLower)) {
                    continue;
                }
                if (!queryLower.isEmpty() && !name.toLowerCase(Locale.ROOT).contains(queryLower)) {
                    continue;
                }
                int width = c.getInt(5);
                int height = c.getInt(6);
                if ("image".equals(kind) && (width <= 0 || height <= 0) && diskFile.canRead()) {
                    try {
                        BitmapFactory.Options bounds = new BitmapFactory.Options();
                        bounds.inJustDecodeBounds = true;
                        BitmapFactory.decodeFile(filePath, bounds);
                        if (bounds.outWidth > 0 && bounds.outHeight > 0) {
                            width = bounds.outWidth;
                            height = bounds.outHeight;
                        }
                    } catch (Exception ignored) {}
                }
                JSONObject it = new JSONObject();
                it.put("id", c.getLong(0));
                it.put("mediaType", kind);
                it.put("name", name);
                it.put("path", filePath);
                it.put("album", bucket);
                it.put("mimeType", safeStr(c.getString(3)));
                it.put("sizeBytes", c.getLong(4) > 0 ? c.getLong(4) : diskFile.length());
                it.put("width", width);
                it.put("height", height);
                it.put("dateModifiedMs", c.getLong(7) * 1000L);
                long taken = c.getLong(9);
                if (taken > 0) it.put("dateTakenMs", taken);
                out.add(it);
            }
        } catch (Exception ignored) {
        }
    }

    private String encodeImageThumbnailBase64(String filePath, int maxWidth, int quality) {
        if (filePath == null || filePath.isEmpty()) return null;
        File f = new File(filePath);
        if (!f.exists() || !f.canRead()) return null;
        try {
            BitmapFactory.Options bounds = new BitmapFactory.Options();
            bounds.inJustDecodeBounds = true;
            BitmapFactory.decodeFile(filePath, bounds);
            if (bounds.outWidth <= 0 || bounds.outHeight <= 0) return null;

            int inSample = 1;
            while (bounds.outWidth / (inSample * 2) >= maxWidth) {
                inSample *= 2;
            }
            BitmapFactory.Options opts = new BitmapFactory.Options();
            opts.inSampleSize = inSample;
            Bitmap bmp = BitmapFactory.decodeFile(filePath, opts);
            if (bmp == null) return null;
            if (bmp.getWidth() > maxWidth) {
                int targetH = Math.max(1, (int) Math.round(bmp.getHeight() * (maxWidth / (double) bmp.getWidth())));
                Bitmap scaled = Bitmap.createScaledBitmap(bmp, maxWidth, targetH, true);
                if (scaled != bmp) bmp.recycle();
                bmp = scaled;
            }
            ByteArrayOutputStream baos = new ByteArrayOutputStream();
            bmp.compress(Bitmap.CompressFormat.JPEG, quality, baos);
            bmp.recycle();
            return Base64.encodeToString(baos.toByteArray(), Base64.NO_WRAP);
        } catch (Exception ignored) {
            return null;
        }
    }

    // ===================== /app/return-session =====================
    private Response handleReturnToSession(JSONObject body) throws Exception {
        String sessionId = body.optString("sessionId", "").trim();
        String workspaceId = body.optString("workspaceId", "").trim();
        boolean force = body.optBoolean("force", false);

        String fgPkg = KaliAccessibilityService.getLastForegroundPackage();
        boolean rootOk = RootShellSession.getInstance().isRootAvailable();
        if (rootOk) {
            try {
                String realFg = RootBridgeHandlers.getForegroundInfo().optString("packageName", "");
                if (!realFg.isEmpty()) fgPkg = realFg;
            } catch (Exception ignored) {}
        }
        boolean alreadyInKaliCode = "com.kalicode.mobile".equals(fgPkg);

        if (!sessionId.isEmpty()) {
            KaliBridgePlugin.dispatchOpenSession(sessionId, workspaceId);
        }

        boolean launched = false;
        String method = "already_foreground";

        if (!alreadyInKaliCode || force) {
            if (rootOk) {
                RootShellSession.ExecResult res = RootBridgeHandlers.bringKaliCodeToFrontRoot(sessionId, workspaceId);
                launched = res.code == 0;
                method = "root_am_start";
            }
            if (!launched) {
                Intent intent = new Intent(appContext, MainActivity.class);
                intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK
                        | Intent.FLAG_ACTIVITY_SINGLE_TOP
                        | Intent.FLAG_ACTIVITY_REORDER_TO_FRONT);
                if (!sessionId.isEmpty()) intent.putExtra("kalicode_session_id", sessionId);
                if (!workspaceId.isEmpty()) intent.putExtra("kalicode_workspace_id", workspaceId);
                appContext.startActivity(intent);
                launched = true;
                method = "intent_start_activity";
            }
        }

        JSONObject o = new JSONObject();
        o.put("ok", true);
        o.put("returned", launched || alreadyInKaliCode);
        o.put("wasForeground", alreadyInKaliCode);
        o.put("method", method);
        if (!sessionId.isEmpty()) o.put("sessionId", sessionId);
        if (!workspaceId.isEmpty()) o.put("workspaceId", workspaceId);
        return Response.ok(o);
    }

    // ===================== /system/settings (SDK + Root unified) =====================
    @SuppressWarnings({"MissingPermission", "deprecation"})
    private Response handleSystemSettingsUnified(JSONObject body) throws Exception {
        String action = body.optString("action", "get").trim().toLowerCase(Locale.ROOT);
        String target = body.optString("target", "").trim().toLowerCase(Locale.ROOT);
        String value = body.has("value") ? String.valueOf(body.opt("value")) : "";

        // On Android 10 (API 29), `svc bluetooth enable` can be killed by SELinux/system.
        // Use Android SDK BluetoothAdapter directly for reliable toggling.
        if ("bluetooth".equals(target) && "set".equals(action)) {
            boolean on = "true".equalsIgnoreCase(value.trim()) || "1".equals(value.trim())
                    || "on".equalsIgnoreCase(value.trim()) || "enable".equalsIgnoreCase(value.trim());
            BluetoothAdapter adapter = BluetoothAdapter.getDefaultAdapter();
            if (adapter != null) {
                boolean ok = on ? adapter.enable() : adapter.disable();
                // Wait briefly for state transition to settle
                long deadline = System.currentTimeMillis() + 2500;
                while (ok && System.currentTimeMillis() < deadline) {
                    if (adapter.isEnabled() == on) break;
                    try { Thread.sleep(120); } catch (InterruptedException ignored) { break; }
                }
                JSONObject o = new JSONObject();
                o.put("ok", ok);
                o.put("action", "set");
                o.put("target", "bluetooth");
                o.put("appliedValue", on);
                o.put("value", adapter.isEnabled());
                o.put("method", "android_sdk");
                return Response.ok(o);
            }
        }

        // On Android 10 (API 29), `cmd notification set_dnd` does not exist (added in API 30).
        // Use NotificationManager.setInterruptionFilter directly (granted automatically via NotificationListenerService).
        if ("dnd".equals(target) && "set".equals(action)) {
            String v = value.trim().toLowerCase(Locale.ROOT);
            String mode;
            int filter;
            int zenInt;
            if ("none".equals(v)) {
                mode = "none";
                filter = NotificationManager.INTERRUPTION_FILTER_NONE;
                zenInt = 2;
            } else if ("alarms".equals(v)) {
                mode = "alarms";
                filter = NotificationManager.INTERRUPTION_FILTER_ALARMS;
                zenInt = 3;
            } else if ("off".equals(v) || "false".equals(v) || "0".equals(v) || "disable".equals(v)) {
                mode = "off";
                filter = NotificationManager.INTERRUPTION_FILTER_ALL;
                zenInt = 0;
            } else {
                mode = "priority";
                filter = NotificationManager.INTERRUPTION_FILTER_PRIORITY;
                zenInt = 1;
            }

            NotificationManager nm = (NotificationManager) appContext.getSystemService(Context.NOTIFICATION_SERVICE);
            if (nm != null && Build.VERSION.SDK_INT >= Build.VERSION_CODES.M && nm.isNotificationPolicyAccessGranted()) {
                nm.setInterruptionFilter(filter);
                JSONObject o = new JSONObject();
                o.put("ok", true);
                o.put("action", "set");
                o.put("target", "dnd");
                o.put("appliedValue", mode);
                o.put("zenMode", zenInt);
                o.put("method", "notification_manager");
                return Response.ok(o);
            }
        }

        return RootBridgeHandlers.handleSystemSettings(body);
    }

    private String safeStr(String s) {
        return s == null ? "" : s;
    }
}
