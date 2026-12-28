package com.kalicode.mobile.bridge;

import android.graphics.Bitmap;
import android.graphics.BitmapFactory;
import android.os.Build;
import android.util.Base64;

import com.kalicode.common.LoopbackHttpServer.Response;
import com.kalicode.mobile.bridge.RootShellSession.ExecResult;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.io.OutputStream;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Comparator;
import java.util.HashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

import static com.kalicode.mobile.bridge.RootShellSession.shellQuote;

/**
 * Root-backed Android Bridge handlers running directly inside KaliCode App
 * through the persistent RootShellSession (su -mm).
 */
public class RootBridgeHandlers {
    private static final String APP_PKG = "com.kalicode.mobile";
    private static final String ACCESSIBILITY_SVC = APP_PKG + "/com.kalicode.mobile.bridge.KaliAccessibilityService";
    private static final String NOTIFICATION_SVC = APP_PKG + "/com.kalicode.mobile.bridge.KaliNotificationService";
    private static final String KALI_ROOT = "/data/local/nhsystem/kali-arm64";

    private static final Map<String, Integer> KEYCODE_MAP = new HashMap<>();

    static {
        KEYCODE_MAP.put("home", 3);
        KEYCODE_MAP.put("back", 4);
        KEYCODE_MAP.put("call", 5);
        KEYCODE_MAP.put("endcall", 6);
        KEYCODE_MAP.put("dpad_up", 19);
        KEYCODE_MAP.put("dpad_down", 20);
        KEYCODE_MAP.put("dpad_left", 21);
        KEYCODE_MAP.put("dpad_right", 22);
        KEYCODE_MAP.put("dpad_center", 23);
        KEYCODE_MAP.put("volume_up", 24);
        KEYCODE_MAP.put("volume_down", 25);
        KEYCODE_MAP.put("power", 26);
        KEYCODE_MAP.put("camera", 27);
        KEYCODE_MAP.put("tab", 61);
        KEYCODE_MAP.put("space", 62);
        KEYCODE_MAP.put("enter", 66);
        KEYCODE_MAP.put("del", 67);
        KEYCODE_MAP.put("backspace", 67);
        KEYCODE_MAP.put("menu", 82);
        KEYCODE_MAP.put("search", 84);
        KEYCODE_MAP.put("media_play_pause", 85);
        KEYCODE_MAP.put("media_stop", 86);
        KEYCODE_MAP.put("media_next", 87);
        KEYCODE_MAP.put("media_previous", 88);
        KEYCODE_MAP.put("escape", 111);
        KEYCODE_MAP.put("media_play", 126);
        KEYCODE_MAP.put("media_pause", 127);
        KEYCODE_MAP.put("recents", 187);
        KEYCODE_MAP.put("app_switch", 187);
        KEYCODE_MAP.put("sleep", 223);
        KEYCODE_MAP.put("wake", 224);
        KEYCODE_MAP.put("wakeup", 224);
        KEYCODE_MAP.put("paste", 279);
    }

    private static ExecResult sh(String cmd, long timeoutMs) throws Exception {
        return RootShellSession.getInstance().exec(cmd, timeoutMs);
    }

    public static Response handleBootstrap() throws Exception {
        JSONObject steps = new JSONObject();

        String existingAcc = sh("settings get secure enabled_accessibility_services", 3000).output.trim();
        if ("null".equals(existingAcc)) existingAcc = "";
        List<String> accList = new ArrayList<>();
        if (!existingAcc.isEmpty()) {
            for (String item : existingAcc.split(":")) {
                String trimmed = item.trim();
                if (!trimmed.isEmpty() && !accList.contains(trimmed)) {
                    accList.add(trimmed);
                }
            }
        }
        if (!accList.contains(ACCESSIBILITY_SVC)) {
            accList.add(ACCESSIBILITY_SVC);
        }
        String joinedAcc = String.join(":", accList);
        ExecResult rAcc1 = sh("settings put secure enabled_accessibility_services " + shellQuote(joinedAcc), 4000);
        ExecResult rAcc2 = sh("settings put secure accessibility_enabled 1", 4000);
        steps.put("accessibility", rAcc1.code == 0 && rAcc2.code == 0);

        ExecResult rNotif = sh("cmd notification allow_listener " + NOTIFICATION_SVC, 4000);
        steps.put("notificationListener", rNotif.code == 0);

        ExecResult rDoze = sh("dumpsys deviceidle whitelist +" + APP_PKG, 4000);
        steps.put("dozeWhitelist", rDoze.code == 0);

        sh("appops set " + APP_PKG + " READ_CLIPBOARD_IN_BACKGROUND allow", 3000);
        sh("appops set " + APP_PKG + " SYSTEM_ALERT_WINDOW allow", 3000);
        sh("appops set " + APP_PKG + " WRITE_SETTINGS allow", 3000);
        steps.put("appOps", true);

        String[] perms = new String[]{
                "android.permission.READ_EXTERNAL_STORAGE",
                "android.permission.WRITE_EXTERNAL_STORAGE",
                "android.permission.READ_CALENDAR",
                "android.permission.WRITE_CALENDAR",
                "android.permission.READ_CONTACTS",
                "android.permission.READ_SMS",
                "android.permission.RECORD_AUDIO",
                "android.permission.ACCESS_FINE_LOCATION",
                "android.permission.ACCESS_COARSE_LOCATION",
                "android.permission.ACCESS_BACKGROUND_LOCATION"
        };
        JSONArray granted = new JSONArray();
        for (String p : perms) {
            ExecResult rg = sh("pm grant " + APP_PKG + " " + p, 3000);
            if (rg.code == 0) granted.put(p);
        }
        steps.put("runtimePermissionsGranted", granted);

        JSONObject o = new JSONObject();
        o.put("ok", true);
        o.put("package", APP_PKG);
        o.put("steps", steps);
        return Response.ok(o);
    }

    public static int[] getScreenSize() {
        try {
            String out = sh("wm size", 2000).output;
            Matcher m = Pattern.compile("Override size:\\s*(\\d+)x(\\d+)").matcher(out);
            if (m.find()) return new int[]{Integer.parseInt(m.group(1)), Integer.parseInt(m.group(2))};
            m = Pattern.compile("Physical size:\\s*(\\d+)x(\\d+)").matcher(out);
            if (m.find()) return new int[]{Integer.parseInt(m.group(1)), Integer.parseInt(m.group(2))};
        } catch (Exception ignored) {
        }
        return new int[]{1440, 3120};
    }

    public static String getProp(String key, String fallback) {
        try {
            String out = sh("getprop " + shellQuote(key), 1500).output.trim();
            return out.isEmpty() ? fallback : out;
        } catch (Exception e) {
            return fallback;
        }
    }

    public static Response handleDeviceInfo() throws Exception {
        JSONObject o = new JSONObject();
        o.put("ok", true);
        o.put("model", Build.MODEL);
        o.put("brand", Build.BRAND);
        o.put("device", Build.DEVICE);
        o.put("androidVersion", Build.VERSION.RELEASE);
        o.put("sdkInt", Build.VERSION.SDK_INT);
        o.put("romVersion", getProp("ro.oxygen.version", getProp("ro.build.display.id", Build.DISPLAY)));

        int[] wh = getScreenSize();
        o.put("screenWidth", wh[0]);
        o.put("screenHeight", wh[1]);
        o.put("density", sh("wm density", 2000).output.trim());

        String batRaw = sh("dumpsys battery", 3000).output;
        JSONObject bat = new JSONObject();
        bat.put("level", parseIntRegex(batRaw, "level:\\s*(\\d+)", -1));
        int tempTenths = parseIntRegex(batRaw, "temperature:\\s*(\\d+)", -1);
        bat.put("temperatureC", tempTenths >= 0 ? tempTenths / 10.0 : -1);
        bat.put("acPowered", batRaw.contains("AC powered: true"));
        bat.put("usbPowered", batRaw.contains("USB powered: true"));
        bat.put("wirelessPowered", batRaw.contains("Wireless powered: true"));
        o.put("battery", bat);

        String memRaw = readTextFile(new File("/proc/meminfo"), 16384);
        JSONObject mem = new JSONObject();
        mem.put("totalMb", Math.round(parseLongRegex(memRaw, "MemTotal:\\s*(\\d+)", 0) / 1024.0));
        mem.put("availableMb", Math.round(parseLongRegex(memRaw, "MemAvailable:\\s*(\\d+)", 0) / 1024.0));
        o.put("memory", mem);

        File sdcard = new File("/sdcard");
        JSONObject storage = new JSONObject();
        storage.put("sdcardTotalGb", Math.round((sdcard.getTotalSpace() / (1024.0 * 1024 * 1024)) * 10.0) / 10.0);
        storage.put("sdcardFreeGb", Math.round((sdcard.getUsableSpace() / (1024.0 * 1024 * 1024)) * 10.0) / 10.0);
        o.put("storage", storage);

        String powerRaw = sh("dumpsys power | grep -E 'mWakefulness=|Display Power:'", 3000).output;
        o.put("screenAwake", powerRaw.contains("Awake") || powerRaw.contains("state=ON"));
        o.put("foreground", getForegroundInfo());

        String wlanIp = sh("ip -4 addr show wlan0 | awk '/inet /{print $2}' | head -n1", 2000).output.trim();
        String ssid = sh("dumpsys wifi | grep -m1 'mWifiInfo SSID:' | sed 's/.*SSID: \\([^,]*\\).*/\\1/'", 2000).output.trim();
        JSONObject net = new JSONObject();
        net.put("wlanIp", wlanIp);
        net.put("wifiSsid", ssid);
        o.put("network", net);

        return Response.ok(o);
    }

    public static JSONObject getForegroundInfo() throws Exception {
        JSONObject fg = new JSONObject();
        String out = sh("dumpsys activity activities | grep -E 'mResumedActivity|topResumedActivity' | head -n 2", 3000).output;
        Matcher m = Pattern.compile("([a-zA-Z0-9._]+)/([a-zA-Z0-9._$]+)").matcher(out);
        if (m.find()) {
            fg.put("packageName", m.group(1));
            fg.put("activity", m.group(2));
        } else {
            String win = sh("dumpsys window windows | grep -E 'mCurrentFocus|mFocusedApp' | head -n 2", 3000).output;
            Matcher m2 = Pattern.compile("([a-zA-Z0-9._]+)/([a-zA-Z0-9._$]+)").matcher(win);
            if (m2.find()) {
                fg.put("packageName", m2.group(1));
                fg.put("activity", m2.group(2));
            }
        }
        return fg;
    }

    public static Response handleAppsList(JSONObject body) throws Exception {
        boolean thirdPartyOnly = body.optBoolean("thirdPartyOnly", true);
        String query = body.optString("query", "").trim().toLowerCase(Locale.ROOT);
        int limit = Math.max(1, Math.min(300, body.optInt("limit", 100)));

        ExecResult res = sh(thirdPartyOnly ? "pm list packages -3" : "pm list packages", 8000);
        List<String> pkgs = new ArrayList<>();
        for (String line : res.output.split("\n")) {
            String t = line.trim();
            if (t.startsWith("package:")) {
                String pkg = t.substring(8).trim();
                if (query.isEmpty() || pkg.toLowerCase(Locale.ROOT).contains(query)) {
                    pkgs.add(pkg);
                }
            }
        }
        pkgs.sort(String::compareTo);
        JSONArray arr = new JSONArray();
        for (int i = 0; i < Math.min(limit, pkgs.size()); i++) arr.put(pkgs.get(i));

        JSONObject o = new JSONObject();
        o.put("ok", true);
        o.put("total", pkgs.size());
        o.put("thirdPartyOnly", thirdPartyOnly);
        o.put("packages", arr);
        o.put("foreground", getForegroundInfo());
        return Response.ok(o);
    }

    public static Response handleAppLaunchRoot(JSONObject body) throws Exception {
        String pkg = body.optString("packageName", "").trim();
        String activity = body.optString("activity", "").trim();
        String uri = body.optString("uri", "").trim();
        String action = body.optString("action", "").trim();

        ExecResult res;
        String resolvedComponent = "";
        String method = "am_start";
        if (!uri.isEmpty() || !action.isEmpty()) {
            String act = action.isEmpty() ? "android.intent.action.VIEW" : action;
            StringBuilder sb = new StringBuilder("am start -a ").append(shellQuote(act));
            if (!uri.isEmpty()) sb.append(" -d ").append(shellQuote(uri));
            if (!pkg.isEmpty() && !activity.isEmpty()) {
                resolvedComponent = pkg + "/" + activity;
                sb.append(" -n ").append(shellQuote(resolvedComponent));
            } else if (!pkg.isEmpty()) {
                sb.append(" -p ").append(shellQuote(pkg));
            }
            res = sh(sb.toString(), 6000);
        } else if (!pkg.isEmpty() && !activity.isEmpty()) {
            resolvedComponent = pkg + "/" + activity;
            res = sh("am start -n " + shellQuote(resolvedComponent), 6000);
        } else if (!pkg.isEmpty()) {
            // Prefer resolving launcher activity + `am start` to avoid verbose `monkey` debug noise
            ExecResult resolved = sh("cmd package resolve-activity --brief " + shellQuote(pkg) + " | tail -n 1", 3000);
            String candidate = resolved.output == null ? "" : resolved.output.trim();
            if (resolved.code == 0 && candidate.contains("/") && !candidate.contains(" ")) {
                resolvedComponent = candidate;
                res = sh("am start -n " + shellQuote(resolvedComponent), 6000);
            } else {
                method = "monkey";
                res = sh("monkey -p " + shellQuote(pkg) + " -c android.intent.category.LAUNCHER 1", 6000);
            }
        } else {
            return Response.error(400, "Must provide packageName, uri, or action");
        }

        try {
            Thread.sleep(250);
        } catch (InterruptedException ignored) {
        }

        boolean ok = res.code == 0 && (res.output == null || (!res.output.contains("Error:") && !res.output.contains("No activities found")));
        JSONObject o = new JSONObject();
        o.put("ok", ok);
        o.put("method", method);
        if (!pkg.isEmpty()) o.put("packageName", pkg);
        if (!resolvedComponent.isEmpty()) o.put("component", resolvedComponent);
        o.put("foreground", getForegroundInfo());
        if (!ok && res.output != null && !res.output.trim().isEmpty()) {
            o.put("error", res.output.trim());
        }
        return Response.ok(o);
    }

    private static boolean isPackagePermissionGranted(String pkg, String permission) {
        try {
            ExecResult chk = sh("dumpsys package " + shellQuote(pkg) + " | grep -F " + shellQuote(permission + ": granted=true"), 3000);
            return chk.output != null && chk.output.contains(permission + ": granted=true");
        } catch (Exception ignored) {
            return false;
        }
    }

    private static boolean isPackageInstalled(String pkg) {
        try {
            ExecResult r = sh("pm path " + shellQuote(pkg), 3000);
            return r.code == 0 && r.output != null && r.output.contains("package:");
        } catch (Exception ignored) {
            return false;
        }
    }

    public static Response handleAppManage(JSONObject body) throws Exception {
        String pkg = body.optString("packageName", "").trim();
        String action = body.optString("action", "info").trim();
        String permission = body.optString("permission", "").trim();
        if (pkg.isEmpty()) return Response.error(400, "packageName is required");

        if (!isPackageInstalled(pkg)) {
            JSONObject notFound = new JSONObject();
            notFound.put("ok", false);
            notFound.put("packageName", pkg);
            notFound.put("action", action);
            notFound.put("error", "Package not found: " + pkg);
            return Response.ok(notFound);
        }

        ExecResult res;
        Boolean wasGranted = null;
        Boolean nowGranted = null;
        switch (action) {
            case "force-stop":
                res = sh("am force-stop " + shellQuote(pkg), 5000);
                break;
            case "clear-data":
                res = sh("pm clear " + shellQuote(pkg), 6000);
                break;
            case "grant-permission":
                if (permission.isEmpty()) return Response.error(400, "permission is required");
                wasGranted = isPackagePermissionGranted(pkg, permission);
                res = sh("pm grant " + shellQuote(pkg) + " " + shellQuote(permission), 5000);
                nowGranted = isPackagePermissionGranted(pkg, permission);
                break;
            case "revoke-permission":
                if (permission.isEmpty()) return Response.error(400, "permission is required");
                wasGranted = isPackagePermissionGranted(pkg, permission);
                res = sh("pm revoke " + shellQuote(pkg) + " " + shellQuote(permission), 5000);
                nowGranted = isPackagePermissionGranted(pkg, permission);
                break;
            case "info":
            default:
                res = sh("dumpsys package " + shellQuote(pkg) + " | grep -E 'versionCode=|versionName=|firstInstallTime=|lastUpdateTime=|userId=|granted=true' | head -n 40", 5000);
                break;
        }

        JSONObject o = new JSONObject();
        o.put("ok", res.code == 0);
        o.put("packageName", pkg);
        o.put("action", action);
        if (!permission.isEmpty()) o.put("permission", permission);
        if (res.code == 0 && wasGranted != null && nowGranted != null) {
            o.put("granted", nowGranted);
            o.put("changed", !wasGranted.equals(nowGranted));
            if ("grant-permission".equals(action) && wasGranted && nowGranted) {
                o.put("alreadyGranted", true);
            } else if ("revoke-permission".equals(action) && !wasGranted && !nowGranted) {
                o.put("alreadyRevoked", true);
            }
        }
        String trimmedOut = res.output == null ? "" : res.output.trim();
        if (!trimmedOut.isEmpty() || "info".equals(action)) {
            o.put("output", trimmedOut);
        }
        return Response.ok(o);
    }

    public static Response handleApkInstall(JSONObject body) throws Exception {
        String rawPath = body.optString("path", "").trim();
        boolean grant = body.optBoolean("grantPermissions", true);
        boolean launchAfter = body.optBoolean("launchAfterInstall", false);
        String pkgName = body.optString("packageName", "").trim();
        if (rawPath.isEmpty()) return Response.error(400, "path is required");

        String resolved = resolveHostOrKaliPath(rawPath);
        String tmpApk = "/data/local/tmp/kalicode_install.apk";
        ExecResult cp = sh("cp " + shellQuote(resolved) + " " + shellQuote(tmpApk) + " && chmod 644 " + shellQuote(tmpApk), 15_000);
        if (cp.code != 0) {
            return Response.error(404, "APK not found or unreadable: " + rawPath + " (" + cp.output.trim() + ")");
        }

        String flags = grant ? "-r -g" : "-r";
        // Use subshell `(exit $rc)` so we preserve pm install's exit code WITHOUT exiting the persistent su shell!
        ExecResult res = sh("pm install " + flags + " " + shellQuote(tmpApk) + "; rc=$?; rm -f " + shellQuote(tmpApk) + "; (exit $rc)", 60_000);
        boolean installed = res.code == 0 && res.output.contains("Success");
        String launchOut = "";
        if (installed && launchAfter && !pkgName.isEmpty()) {
            launchOut = sh("monkey -p " + shellQuote(pkgName) + " -c android.intent.category.LAUNCHER 1", 6000).output.trim();
        }

        JSONObject o = new JSONObject();
        o.put("ok", installed);
        o.put("resolvedSource", resolved);
        o.put("output", res.output.trim());
        if (!launchOut.isEmpty()) o.put("launchOutput", launchOut);
        return Response.ok(o);
    }

    public static Response handleLogcatRead(JSONObject body) throws Exception {
        String pkg = body.optString("packageName", "").trim();
        String tag = body.optString("tag", "").trim();
        String level = body.optString("level", "I").trim().toUpperCase(Locale.ROOT);
        int lines = Math.max(1, Math.min(1000, body.optInt("lines", 120)));
        boolean clearAfter = body.optBoolean("clearAfter", false);

        if (!Arrays.asList("V", "D", "I", "W", "E", "F").contains(level)) level = "I";

        StringBuilder cmd = new StringBuilder("logcat -d -v time -t ").append(lines);
        String pidStr = "";
        if (!pkg.isEmpty()) {
            pidStr = sh("pidof " + shellQuote(pkg), 2000).output.trim();
            if (!pidStr.isEmpty()) {
                cmd.append(" --pid=").append(pidStr.split("\\s+")[0]);
            }
        }
        if (!tag.isEmpty()) {
            cmd.append(" ").append(shellQuote(tag + ":" + level)).append(" '*:S'");
        } else {
            cmd.append(" '*:").append(level).append("'");
        }

        ExecResult res = sh(cmd.toString(), 8000);
        String text = res.output;
        if (text.length() > 48_000) text = text.substring(text.length() - 48_000);
        if (clearAfter) sh("logcat -c", 2000);

        JSONObject o = new JSONObject();
        o.put("ok", res.code == 0);
        o.put("packageName", pkg);
        o.put("pid", pidStr);
        o.put("level", level);
        o.put("linesRequested", lines);
        o.put("log", text);
        return Response.ok(o);
    }

    public static Response handleScreenCapture(File cacheDir, JSONObject body) throws Exception {
        int maxSide = Math.max(320, Math.min(3200, body.optInt("maxSide", 1080)));
        int quality = Math.max(30, Math.min(100, body.optInt("quality", 75)));
        String format = body.optString("format", "jpeg").trim().toLowerCase(Locale.ROOT);
        String saveToKaliPath = body.optString("saveToKaliPath", "").trim();

        File tmpPng = new File(cacheDir, "kalicode_cap.png");
        ExecResult cap = sh(
                "screencap -p " + shellQuote(tmpPng.getAbsolutePath()) + " && chmod 644 " + shellQuote(tmpPng.getAbsolutePath()),
                8000
        );
        if (cap.code != 0 || !tmpPng.exists() || tmpPng.length() == 0) {
            return Response.error(500, "screencap failed: " + cap.output.trim());
        }

        Bitmap bmp = BitmapFactory.decodeFile(tmpPng.getAbsolutePath());
        //noinspection ResultOfMethodCallIgnored
        tmpPng.delete();
        if (bmp == null) return Response.error(500, "Failed to decode screencap PNG");

        int origW = bmp.getWidth();
        int origH = bmp.getHeight();
        Bitmap outBmp = bmp;
        int outW = origW;
        int outH = origH;
        int longest = Math.max(origW, origH);
        if (longest > maxSide) {
            double ratio = (double) maxSide / (double) longest;
            outW = Math.max(1, (int) Math.round(origW * ratio));
            outH = Math.max(1, (int) Math.round(origH * ratio));
            outBmp = Bitmap.createScaledBitmap(bmp, outW, outH, true);
            if (outBmp != bmp) bmp.recycle();
        }

        ByteArrayOutputStream baos = new ByteArrayOutputStream(128 * 1024);
        String mimeType;
        if ("png".equals(format)) {
            outBmp.compress(Bitmap.CompressFormat.PNG, 100, baos);
            mimeType = "image/png";
        } else {
            outBmp.compress(Bitmap.CompressFormat.JPEG, quality, baos);
            mimeType = "image/jpeg";
        }
        outBmp.recycle();

        byte[] imgBytes = baos.toByteArray();
        String savedPath = "";
        if (!saveToKaliPath.isEmpty()) {
            File stageFile = new File(cacheDir, "kalicode_cap_out.bin");
            try (FileOutputStream fos = new FileOutputStream(stageFile)) {
                fos.write(imgBytes);
            }
            String hostDest = toKaliHostPath(saveToKaliPath);
            String parentDir = new File(hostDest).getParent();
            sh(
                    "mkdir -p " + shellQuote(parentDir)
                            + " && cp " + shellQuote(stageFile.getAbsolutePath()) + " " + shellQuote(hostDest)
                            + " && chown 20000:20000 " + shellQuote(hostDest),
                    4000
            );
            //noinspection ResultOfMethodCallIgnored
            stageFile.delete();
            savedPath = saveToKaliPath;
        }

        JSONObject o = new JSONObject();
        o.put("ok", true);
        o.put("mimeType", mimeType);
        o.put("base64", Base64.encodeToString(imgBytes, Base64.NO_WRAP));
        o.put("width", outW);
        o.put("height", outH);
        o.put("screenWidth", origW);
        o.put("screenHeight", origH);
        o.put("scaleX", (double) origW / (double) outW);
        o.put("scaleY", (double) origH / (double) outH);
        o.put("sizeBytes", imgBytes.length);
        if (!savedPath.isEmpty()) o.put("savedPath", savedPath);
        return Response.ok(o);
    }

    public static Response handleUiTapFallback(JSONObject body) throws Exception {
        int[] wh = getScreenSize();
        boolean normalized = body.optBoolean("normalized", false);
        double rx = body.optDouble("x", -1);
        double ry = body.optDouble("y", -1);
        if (rx < 0 || ry < 0) return Response.error(400, "x and y are required");

        int x = normalized ? (int) Math.round(rx * wh[0]) : (int) Math.round(rx);
        int y = normalized ? (int) Math.round(ry * wh[1]) : (int) Math.round(ry);
        boolean longPress = body.optBoolean("longPress", false)
                || "longclick".equalsIgnoreCase(body.optString("mode", ""));
        boolean doubleClick = "doubleclick".equalsIgnoreCase(body.optString("mode", ""));
        int durationMs = body.optInt("durationMs", 650);

        ExecResult res = longPress
                ? sh("input swipe " + x + " " + y + " " + x + " " + y + " " + durationMs, 5000)
                : doubleClick
                ? sh("input tap " + x + " " + y + " && sleep 0.09 && input tap " + x + " " + y, 5000)
                : sh("input tap " + x + " " + y, 4000);

        JSONObject o = new JSONObject();
        o.put("ok", res.code == 0);
        o.put("x", x);
        o.put("y", y);
        o.put("method", "root_input");
        return Response.ok(o);
    }

    public static Response handleUiSwipeFallback(JSONObject body) throws Exception {
        int[] wh = getScreenSize();
        boolean normalized = body.optBoolean("normalized", false);
        String direction = body.optString("direction", "").trim().toLowerCase(Locale.ROOT);
        int durationMs = Math.max(80, Math.min(3000, body.optInt("durationMs", 320)));

        int x1, y1, x2, y2;
        if (!direction.isEmpty()) {
            int cx = wh[0] / 2;
            int cy = wh[1] / 2;
            switch (direction) {
                case "up": x1 = cx; y1 = (int) (wh[1] * 0.76); x2 = cx; y2 = (int) (wh[1] * 0.24); break;
                case "down": x1 = cx; y1 = (int) (wh[1] * 0.24); x2 = cx; y2 = (int) (wh[1] * 0.76); break;
                case "left": x1 = (int) (wh[0] * 0.82); y1 = cy; x2 = (int) (wh[0] * 0.18); y2 = cy; break;
                case "right": x1 = (int) (wh[0] * 0.18); y1 = cy; x2 = (int) (wh[0] * 0.82); y2 = cy; break;
                default: return Response.error(400, "Invalid direction: " + direction);
            }
        } else {
            double rx1 = body.optDouble("x1", -1);
            double ry1 = body.optDouble("y1", -1);
            double rx2 = body.optDouble("x2", -1);
            double ry2 = body.optDouble("y2", -1);
            if (rx1 < 0 || ry1 < 0 || rx2 < 0 || ry2 < 0) return Response.error(400, "Provide direction or x1,y1,x2,y2");
            x1 = normalized ? (int) Math.round(rx1 * wh[0]) : (int) Math.round(rx1);
            y1 = normalized ? (int) Math.round(ry1 * wh[1]) : (int) Math.round(ry1);
            x2 = normalized ? (int) Math.round(rx2 * wh[0]) : (int) Math.round(rx2);
            y2 = normalized ? (int) Math.round(ry2 * wh[1]) : (int) Math.round(ry2);
        }

        ExecResult res = sh("input swipe " + x1 + " " + y1 + " " + x2 + " " + y2 + " " + durationMs, 6000);
        JSONObject o = new JSONObject();
        o.put("ok", res.code == 0);
        o.put("from", new JSONArray(Arrays.asList(x1, y1)));
        o.put("to", new JSONArray(Arrays.asList(x2, y2)));
        o.put("method", "root_input");
        return Response.ok(o);
    }

    public static Response handleUiKeyeventRoot(JSONObject body) throws Exception {
        String key = body.optString("key", "").trim().toLowerCase(Locale.ROOT);
        if (key.isEmpty()) return Response.error(400, "key is required");

        int code;
        if (KEYCODE_MAP.containsKey(key)) {
            code = KEYCODE_MAP.get(key);
        } else {
            try {
                code = Integer.parseInt(key);
                if (code < 0 || code > 1000) {
                    return Response.error(400, "Keycode out of valid range (0-1000): " + code);
                }
            } catch (NumberFormatException e) {
                return Response.error(400, "Unknown key: " + key);
            }
        }

        ExecResult res = sh("input keyevent " + code, 4000);
        JSONObject o = new JSONObject();
        o.put("ok", res.code == 0);
        o.put("key", key);
        o.put("keycode", code);
        return Response.ok(o);
    }

    public static Response handleUiDumpXml(File cacheDir) throws Exception {
        File xmlFile = new File(cacheDir, "kalicode_uidump.xml");
        //noinspection ResultOfMethodCallIgnored
        xmlFile.delete();
        ExecResult res = sh(
                "uiautomator dump " + shellQuote(xmlFile.getAbsolutePath()) + " && chmod 644 " + shellQuote(xmlFile.getAbsolutePath()),
                8000
        );
        if (!xmlFile.exists()) {
            return Response.error(500, "uiautomator dump failed: " + res.output.trim());
        }
        String xml = readTextFile(xmlFile, 256 * 1024);
        JSONObject o = new JSONObject();
        o.put("ok", true);
        o.put("foreground", getForegroundInfo());
        o.put("xml", xml);
        return Response.ok(o);
    }

    private static File resolveSdcardDir(String aliasOrPath) {
        if (aliasOrPath == null || aliasOrPath.trim().isEmpty()) return new File("/sdcard/Download");
        String p = aliasOrPath.trim();
        switch (p.toLowerCase(Locale.ROOT)) {
            case "sdcard":
            case "root": return new File("/sdcard");
            case "downloads":
            case "download": return new File("/sdcard/Download");
            case "screenshots": return new File("/sdcard/Pictures/Screenshots");
            case "dcim":
            case "camera": return new File("/sdcard/DCIM/Camera");
            case "documents": return new File("/sdcard/Documents");
            case "kalicode": return new File("/sdcard/Download/KaliCode");
            default: {
                File raw = (p.startsWith("/sdcard") || p.startsWith("/storage/emulated/0"))
                        ? new File(p)
                        : new File("/sdcard", p);
                try {
                    String canon = raw.getCanonicalPath();
                    String sdCanon = new File("/sdcard").getCanonicalPath();
                    String emuCanon = new File("/storage/emulated/0").getCanonicalPath();
                    if (!canon.equals(sdCanon) && !canon.startsWith(sdCanon + File.separator)
                            && !canon.equals(emuCanon) && !canon.startsWith(emuCanon + File.separator)) {
                        return new File("/sdcard");
                    }
                    return new File(canon);
                } catch (Exception ignored) {
                    return new File("/sdcard");
                }
            }
        }
    }

    public static Response handleStorageList(JSONObject body) throws Exception {
        String alias = body.optString("alias", "");
        String path = body.optString("path", "");
        int maxEntries = Math.max(1, Math.min(200, body.optInt("maxEntries", 60)));

        File dir = resolveSdcardDir(!path.isEmpty() ? path : alias);
        File[] files = dir.exists() ? dir.listFiles() : null;
        if ("screenshots".equalsIgnoreCase(alias) && (files == null || files.length == 0)) {
            File alt = new File("/sdcard/DCIM/Screenshots");
            if (alt.exists()) {
                dir = alt;
                files = dir.listFiles();
            }
        }
        if (!dir.exists() || !dir.isDirectory()) {
            // Built-in aliases (e.g. screenshots before first screenshot is taken) return empty list cleanly instead of 404
            if (path.isEmpty() && !alias.isEmpty()) {
                JSONObject empty = new JSONObject();
                empty.put("ok", true);
                empty.put("exists", false);
                empty.put("directory", dir.getAbsolutePath());
                empty.put("total", 0);
                empty.put("entries", new JSONArray());
                empty.put("note", "Directory does not exist yet on this device");
                return Response.ok(empty);
            }
            return Response.error(404, "Directory not found: " + dir.getAbsolutePath());
        }

        if (files == null) files = new File[0];
        final Map<File, Long> mtimeMap = new java.util.HashMap<>(files.length);
        for (File f : files) mtimeMap.put(f, f.lastModified());
        Arrays.sort(files, (a, b) -> Long.compare(
                mtimeMap.getOrDefault(b, 0L),
                mtimeMap.getOrDefault(a, 0L)
        ));

        JSONArray arr = new JSONArray();
        for (int i = 0; i < Math.min(maxEntries, files.length); i++) {
            File f = files[i];
            JSONObject item = new JSONObject();
            item.put("name", f.getName());
            item.put("path", f.getAbsolutePath());
            item.put("isDir", f.isDirectory());
            item.put("size", f.isDirectory() ? 0 : f.length());
            item.put("mtimeMs", mtimeMap.getOrDefault(f, 0L));
            arr.put(item);
        }

        JSONObject o = new JSONObject();
        o.put("ok", true);
        o.put("directory", dir.getAbsolutePath());
        o.put("total", files.length);
        o.put("entries", arr);
        return Response.ok(o);
    }

    public static Response handleStorageRead(JSONObject body) throws Exception {
        String rawPath = body.optString("path", "").trim();
        String mode = body.optString("mode", "text").trim().toLowerCase(Locale.ROOT);
        int maxBytes = Math.max(1024, Math.min(4 * 1024 * 1024, body.optInt("maxBytes", 256 * 1024)));
        String destKaliPath = body.optString("destKaliPath", "").trim();

        if (rawPath.isEmpty()) return Response.error(400, "path is required");
        File f = resolveSdcardDir(rawPath);
        if (!f.exists() || !f.isFile()) return Response.error(404, "File not found: " + f.getAbsolutePath());

        JSONObject o = new JSONObject();
        o.put("ok", true);
        o.put("path", f.getAbsolutePath());
        o.put("size", f.length());

        if ("copy-to-kali".equals(mode)) {
            if (destKaliPath.isEmpty()) destKaliPath = "/home/dev/.kalicode/exchange/" + f.getName();
            String hostDest = toKaliHostPath(destKaliPath);
            String parent = new File(hostDest).getParent();
            ExecResult cp = sh(
                    "mkdir -p " + shellQuote(parent)
                            + " && cp " + shellQuote(f.getAbsolutePath()) + " " + shellQuote(hostDest)
                            + " && chown 20000:20000 " + shellQuote(hostDest),
                    15_000
            );
            if (cp.code != 0) return Response.error(500, "copy-to-kali failed: " + cp.output.trim());
            o.put("kaliPath", destKaliPath);
        } else if ("base64".equals(mode)) {
            byte[] data = readBytes(f, maxBytes);
            o.put("base64", Base64.encodeToString(data, Base64.NO_WRAP));
            o.put("truncated", f.length() > maxBytes);
        } else {
            o.put("text", readTextFile(f, maxBytes));
            o.put("truncated", f.length() > maxBytes);
        }
        return Response.ok(o);
    }

    public static Response handleStorageWrite(JSONObject body) throws Exception {
        String sourceKaliPath = body.optString("sourceKaliPath", "").trim();
        String text = body.has("text") ? body.optString("text", "") : null;
        String base64 = body.optString("base64", "").trim();
        String destPath = body.optString("destPath", "").trim();
        boolean scanMedia = body.optBoolean("scanMedia", true);

        if (destPath.isEmpty()) return Response.error(400, "destPath is required");
        File dest = (destPath.startsWith("/sdcard") || destPath.startsWith("/storage/emulated/0"))
                ? new File(destPath)
                : new File("/sdcard/Download/KaliCode", destPath);
        if (dest.getParentFile() != null) dest.getParentFile().mkdirs();

        if (!sourceKaliPath.isEmpty()) {
            String src = resolveHostOrKaliPath(sourceKaliPath);
            ExecResult cp = sh(
                    "mkdir -p " + shellQuote(dest.getParentFile().getAbsolutePath())
                            + " && cp " + shellQuote(src) + " " + shellQuote(dest.getAbsolutePath()),
                    15_000
            );
            if (cp.code != 0) return Response.error(404, "Source file copy failed: " + cp.output.trim());
        } else if (!base64.isEmpty()) {
            byte[] bytes = Base64.decode(base64, Base64.DEFAULT);
            try (FileOutputStream fos = new FileOutputStream(dest)) {
                fos.write(bytes);
            }
        } else if (text != null) {
            try (FileOutputStream fos = new FileOutputStream(dest)) {
                fos.write(text.getBytes(StandardCharsets.UTF_8));
            }
        } else {
            return Response.error(400, "Provide sourceKaliPath, text, or base64");
        }

        if (scanMedia) {
            sh("am broadcast -a android.intent.action.MEDIA_SCANNER_SCAN_FILE -d " + shellQuote("file://" + dest.getAbsolutePath()), 3000);
        }

        JSONObject o = new JSONObject();
        o.put("ok", true);
        o.put("path", dest.getAbsolutePath());
        o.put("size", dest.length());
        return Response.ok(o);
    }

    public static Response handleSystemSettings(JSONObject body) throws Exception {
        String action = body.optString("action", "get").trim().toLowerCase(Locale.ROOT);
        String target = body.optString("target", "").trim().toLowerCase(Locale.ROOT);
        String value = body.has("value") ? String.valueOf(body.opt("value")) : "";

        ExecResult res;
        JSONObject o = new JSONObject();
        o.put("action", action);
        o.put("target", target);

        switch (target) {
            case "wifi": {
                if ("set".equals(action)) {
                    boolean on = isTruthy(value);
                    res = sh("svc wifi " + (on ? "enable" : "disable"), 4000);
                    o.put("appliedValue", on);
                } else {
                    res = sh("settings get global wifi_on", 3000);
                    String raw = res.output.trim();
                    o.put("value", "1".equals(raw) || "2".equals(raw));
                    o.put("rawValue", raw);
                }
                break;
            }
            case "bluetooth": {
                if ("set".equals(action)) {
                    boolean on = isTruthy(value);
                    res = sh("svc bluetooth " + (on ? "enable" : "disable"), 4000);
                    o.put("appliedValue", on);
                } else {
                    res = sh("settings get global bluetooth_on", 3000);
                    String raw = res.output.trim();
                    o.put("value", "1".equals(raw));
                    o.put("rawValue", raw);
                }
                break;
            }
            case "brightness": {
                if ("set".equals(action)) {
                    int parsed;
                    try {
                        parsed = Integer.parseInt(value.trim());
                    } catch (NumberFormatException e) {
                        return Response.error(400, "Invalid integer brightness value: " + value);
                    }
                    int b = Math.max(0, Math.min(255, parsed));
                    sh("settings put system screen_brightness_mode 0", 2000);
                    res = sh("settings put system screen_brightness " + b, 3000);
                    o.put("appliedValue", b);
                } else {
                    res = sh("settings get system screen_brightness", 3000);
                    int b = parseIntRegex(res.output, "(\\d+)", -1);
                    if (b >= 0) o.put("value", b);
                    else o.put("value", res.output.trim());
                }
                break;
            }
            case "screen_timeout": {
                if ("set".equals(action)) {
                    int parsed;
                    try {
                        parsed = Integer.parseInt(value.trim());
                    } catch (NumberFormatException e) {
                        return Response.error(400, "Invalid integer screen_timeout value: " + value);
                    }
                    int ms = Math.max(15000, parsed);
                    res = sh("settings put system screen_off_timeout " + ms, 3000);
                    o.put("appliedValue", ms);
                } else {
                    res = sh("settings get system screen_off_timeout", 3000);
                    int ms = parseIntRegex(res.output, "(\\d+)", -1);
                    if (ms >= 0) o.put("value", ms);
                    else o.put("value", res.output.trim());
                }
                break;
            }
            case "dnd": {
                if ("set".equals(action)) {
                    String mode = isTruthy(value) ? "priority" : "off";
                    if (Arrays.asList("none", "alarms", "priority", "off").contains(value.toLowerCase(Locale.ROOT))) {
                        mode = value.toLowerCase(Locale.ROOT);
                    }
                    int zenInt = "none".equals(mode) ? 2 : "alarms".equals(mode) ? 3 : "priority".equals(mode) ? 1 : 0;
                    res = sh("settings put global zen_mode " + zenInt, 3000);
                    o.put("appliedValue", mode);
                    o.put("zenMode", zenInt);
                } else {
                    res = sh("settings get global zen_mode", 3000);
                    int zen = parseIntRegex(res.output, "(\\d+)", -1);
                    o.put("value", zen > 0);
                    if (zen >= 0) o.put("zenMode", zen);
                }
                break;
            }
            case "volume": {
                String stream = body.optString("stream", "media").trim().toLowerCase(Locale.ROOT);
                int streamId = "ring".equals(stream) ? 2 : "alarm".equals(stream) ? 4 : "notification".equals(stream) ? 5 : 3;
                o.put("stream", stream);
                if ("set".equals(action)) {
                    int parsed;
                    try {
                        parsed = Integer.parseInt(value.trim());
                    } catch (NumberFormatException e) {
                        return Response.error(400, "Invalid integer volume value: " + value);
                    }
                    int v = Math.max(0, Math.min(30, parsed));
                    res = sh("media volume --stream " + streamId + " --set " + v, 3000);
                    o.put("appliedValue", v);
                } else {
                    res = sh("media volume --stream " + streamId + " --get", 3000);
                    Matcher mv = Pattern.compile("volume is (\\d+) in range \\[(\\d+)\\.\\.(\\d+)\\]").matcher(res.output);
                    if (mv.find()) {
                        o.put("value", Integer.parseInt(mv.group(1)));
                        o.put("min", Integer.parseInt(mv.group(2)));
                        o.put("max", Integer.parseInt(mv.group(3)));
                    } else {
                        o.put("value", res.output.trim());
                    }
                }
                break;
            }
            case "airplane": {
                if ("set".equals(action)) {
                    boolean on = isTruthy(value);
                    res = sh("settings put global airplane_mode_on " + (on ? "1" : "0")
                            + " && am broadcast -a android.intent.action.AIRPLANE_MODE --ez state " + on, 4000);
                    o.put("appliedValue", on);
                } else {
                    res = sh("settings get global airplane_mode_on", 3000);
                    o.put("value", "1".equals(res.output.trim()));
                }
                break;
            }
            case "raw": {
                String ns = body.optString("namespace", "system").trim().toLowerCase(Locale.ROOT);
                String key = body.optString("key", "").trim();
                if (!Arrays.asList("system", "secure", "global").contains(ns) || key.isEmpty()) {
                    return Response.error(400, "namespace (system|secure|global) and key are required");
                }
                o.put("namespace", ns);
                o.put("key", key);
                if ("set".equals(action)) {
                    res = sh("settings put " + ns + " " + shellQuote(key) + " " + shellQuote(value), 3000);
                    o.put("appliedValue", value);
                } else {
                    res = sh("settings get " + ns + " " + shellQuote(key), 3000);
                    o.put("value", res.output.trim());
                }
                break;
            }
            default:
                return Response.error(400, "Unsupported settings target: " + target);
        }

        o.put("ok", res.code == 0);
        if (res.code != 0 && res.output != null && !res.output.trim().isEmpty()) {
            o.put("error", res.output.trim());
        }
        return Response.ok(o);
    }

    private static JSONObject inspectActiveMediaSession() throws Exception {
        ExecResult res = sh("dumpsys media_session", 4000);
        String raw = res.output == null ? "" : res.output;
        String activePkg = "";
        String playbackState = "";
        String description = "";
        boolean playing = false;
        boolean foundActive = false;

        String curPkg = "";
        boolean curActive = false;
        for (String line : raw.split("\n")) {
            String t = line.trim();
            if (t.startsWith("package=")) {
                curPkg = t.substring("package=".length()).trim();
                curActive = false;
            } else if (t.startsWith("active=")) {
                curActive = t.contains("active=true");
            } else if (t.startsWith("state=PlaybackState")) {
                // Ignore non-media placeholder telecom session
                if (curPkg.isEmpty() || "com.android.server.telecom".equals(curPkg)) continue;
                boolean isPlaying = t.contains("state=3") || t.toLowerCase(Locale.ROOT).contains("playing");
                if (curActive || isPlaying || (!foundActive && !t.contains("state=0"))) {
                    activePkg = curPkg;
                    playbackState = t;
                    playing = isPlaying;
                    foundActive = curActive || isPlaying;
                    if (isPlaying) break;
                }
            } else if (t.startsWith("metadata:") && !curPkg.isEmpty() && curPkg.equals(activePkg)) {
                int idx = t.indexOf("description=");
                if (idx >= 0) description = t.substring(idx + "description=".length()).trim();
            }
        }

        JSONObject info = new JSONObject();
        info.put("activeSession", foundActive && !activePkg.isEmpty());
        info.put("playing", playing);
        if (!activePkg.isEmpty()) info.put("packageName", activePkg);
        if (!playbackState.isEmpty()) info.put("playbackState", playbackState);
        if (!description.isEmpty()) info.put("description", description);
        return info;
    }

    public static Response handleMediaControl(JSONObject body) throws Exception {
        String action = body.optString("action", "status").trim().toLowerCase(Locale.ROOT);
        if ("status".equals(action)) {
            JSONObject o = inspectActiveMediaSession();
            o.put("ok", true);
            o.put("action", "status");
            return Response.ok(o);
        }
        int code;
        switch (action) {
            case "play": code = 126; break;
            case "pause": code = 127; break;
            case "play_pause": code = 85; break;
            case "next": code = 87; break;
            case "previous": code = 88; break;
            case "stop": code = 86; break;
            default: return Response.error(400, "Unsupported media action: " + action);
        }
        JSONObject before = inspectActiveMediaSession();
        ExecResult res = sh("input keyevent " + code, 3000);
        JSONObject o = new JSONObject();
        o.put("ok", res.code == 0);
        o.put("action", action);
        o.put("hadActiveSession", before.optBoolean("activeSession", false));
        if (!before.optBoolean("activeSession", false)) {
            o.put("note", "No active media session was detected when sending keyevent");
        }
        return Response.ok(o);
    }

    // ===================== /location/get (dumpsys fallback) =====================
    public static JSONObject handleLocationDumpsysFallback() {
        try {
            ExecResult res = sh("dumpsys location | grep -E 'last location=|Location\\[' | head -n 40", 4000);
            String raw = res.output == null ? "" : res.output;
            // Example: Location[fused 31.230416,121.473701 hAcc=15 et=+1d2h3m ... alt=12.0 ...]
            Pattern p = Pattern.compile(
                    "Location\\[([a-zA-Z0-9_]+)\\s+(-?\\d+\\.\\d+),(-?\\d+\\.\\d+)([^\\]]*)\\]"
            );
            Matcher m = p.matcher(raw);
            JSONObject best = null;
            double bestAcc = Double.MAX_VALUE;
            while (m.find()) {
                String provider = m.group(1);
                double lat = Double.parseDouble(m.group(2));
                double lon = Double.parseDouble(m.group(3));
                String rest = m.group(4);
                double acc = 9999.0;
                Matcher ma = Pattern.compile("hAcc=(\\d+(?:\\.\\d+)?)").matcher(rest);
                if (ma.find()) {
                    try { acc = Double.parseDouble(ma.group(1)); } catch (NumberFormatException ignored) {}
                }
                if (best == null || acc < bestAcc) {
                    bestAcc = acc;
                    best = new JSONObject();
                    best.put("provider", provider);
                    best.put("latitude", lat);
                    best.put("longitude", lon);
                    if (acc < 9999.0) best.put("accuracyMeters", acc);
                    Matcher malt = Pattern.compile("alt=(-?\\d+(?:\\.\\d+)?)").matcher(rest);
                    if (malt.find()) {
                        try { best.put("altitude", Double.parseDouble(malt.group(1))); } catch (NumberFormatException ignored) {}
                    }
                    best.put("source", "dumpsys_location");
                }
            }
            return best;
        } catch (Exception ignored) {
            return null;
        }
    }

    // ===================== /screen/power =====================
    public static JSONObject readScreenPowerStatus() throws Exception {
        String powerRaw = sh("dumpsys power | grep -E 'mWakefulness=|Display Power:|mStayOn='", 3000).output;
        String winRaw = sh("dumpsys window policy | grep -E 'mShowingLockscreen|isStatusBarKeyguard|mDreamingLockscreen|showing='", 3000).output;
        String batRaw = sh("dumpsys battery | grep -E 'powered: true'", 2000).output;
        String staySetting = sh("settings get global stay_on_while_plugged_in", 2000).output.trim();
        boolean awake = powerRaw.contains("mWakefulness=Awake") || powerRaw.contains("state=ON");
        boolean stayOn = powerRaw.contains("mStayOn=true");
        boolean pluggedIn = batRaw.contains("powered: true");
        int stayOnMask = parseIntRegex(staySetting, "(\\d+)", 0);
        boolean keyguardLocked = winRaw.contains("mShowingLockscreen=true")
                || winRaw.contains("isStatusBarKeyguard=true")
                || winRaw.contains("showing=true");
        String displayState = "UNKNOWN";
        Matcher md = Pattern.compile("state=([A-Z_]+)").matcher(powerRaw);
        if (md.find()) displayState = md.group(1);

        JSONObject s = new JSONObject();
        s.put("screenAwake", awake);
        s.put("displayState", displayState);
        s.put("keyguardLocked", keyguardLocked);
        s.put("stayOn", stayOn);
        s.put("pluggedIn", pluggedIn);
        s.put("stayOnWhilePluggedIn", stayOnMask > 0);
        s.put("foreground", getForegroundInfo());
        return s;
    }

    public static Response handleScreenPower(JSONObject body) throws Exception {
        String action = body.optString("action", "status").trim().toLowerCase(Locale.ROOT);
        String pin = body.optString("pin", "").trim();

        switch (action) {
            case "status": {
                JSONObject o = readScreenPowerStatus();
                o.put("ok", true);
                o.put("action", "status");
                return Response.ok(o);
            }
            case "wake": {
                sh("input keyevent 224", 3000);
                Thread.sleep(300);
                JSONObject o = readScreenPowerStatus();
                o.put("ok", o.optBoolean("screenAwake", false));
                o.put("action", "wake");
                return Response.ok(o);
            }
            case "sleep": {
                sh("input keyevent 223", 3000);
                Thread.sleep(250);
                JSONObject o = readScreenPowerStatus();
                o.put("ok", true);
                o.put("action", "sleep");
                return Response.ok(o);
            }
            case "stay_on": {
                ExecResult r = sh("svc power stayon true", 3000);
                JSONObject o = readScreenPowerStatus();
                o.put("ok", r.code == 0);
                o.put("action", "stay_on");
                if (!o.optBoolean("pluggedIn", false)) {
                    o.put("note", "stay_on_while_plugged_in is enabled, but device is currently on battery (not plugged in), so stayOn stays false until connected to power");
                }
                return Response.ok(o);
            }
            case "stay_off": {
                ExecResult r = sh("svc power stayon false", 3000);
                JSONObject o = readScreenPowerStatus();
                o.put("ok", r.code == 0);
                o.put("action", "stay_off");
                return Response.ok(o);
            }
            case "unlock": {
                sh("input keyevent 224", 3000);
                Thread.sleep(350);
                JSONObject st = readScreenPowerStatus();
                if (st.optBoolean("keyguardLocked", false)) {
                    sh("wm dismiss-keyguard", 3000);
                    Thread.sleep(250);
                    int[] wh = getScreenSize();
                    int cx = wh[0] / 2;
                    int y1 = (int) (wh[1] * 0.82);
                    int y2 = (int) (wh[1] * 0.22);
                    sh("input swipe " + cx + " " + y1 + " " + cx + " " + y2 + " 240", 3000);
                    Thread.sleep(400);
                    st = readScreenPowerStatus();
                    if (st.optBoolean("keyguardLocked", false) && !pin.isEmpty()) {
                        String safePin = pin.replaceAll("[^a-zA-Z0-9]", "");
                        if (!safePin.isEmpty()) {
                            sh("input text " + shellQuote(safePin) + " && input keyevent 66", 4000);
                            Thread.sleep(500);
                            st = readScreenPowerStatus();
                        }
                    }
                }
                st.put("ok", st.optBoolean("screenAwake", false) && !st.optBoolean("keyguardLocked", true));
                st.put("action", "unlock");
                return Response.ok(st);
            }
            default:
                return Response.error(400, "Unsupported screen power action: " + action);
        }
    }

    // ===================== /shell/exec =====================
    public static Response handleShellExec(JSONObject body) throws Exception {
        String command = body.optString("command", "").trim();
        if (command.isEmpty()) {
            return Response.error(400, "command is required");
        }
        long timeoutMs = Math.max(1000, Math.min(60_000, body.optLong("timeoutMs", 10_000)));
        boolean asRoot = body.optBoolean("asRoot", true);
        int maxOutputChars = Math.max(512, Math.min(32_000, body.optInt("maxOutputChars", 12_000)));

        String actualCmd = asRoot ? command : ("su 2000 -c " + shellQuote(command));
        long t0 = System.currentTimeMillis();
        ExecResult res;
        try {
            res = sh(actualCmd, timeoutMs);
        } catch (Exception e) {
            long durationMs = System.currentTimeMillis() - t0;
            JSONObject err = new JSONObject();
            err.put("ok", false);
            err.put("timedOut", durationMs >= timeoutMs - 200);
            err.put("asRoot", asRoot);
            err.put("durationMs", durationMs);
            err.put("timeoutMs", timeoutMs);
            err.put("error", durationMs >= timeoutMs - 200
                    ? ("Command timed out after " + timeoutMs + "ms")
                    : ("Shell execution failed: " + e.getMessage()));
            return Response.ok(err);
        }
        long durationMs = System.currentTimeMillis() - t0;

        String out = res.output == null ? "" : res.output;
        boolean truncated = false;
        if (out.length() > maxOutputChars) {
            out = out.substring(0, maxOutputChars) + "\n… [truncated]";
            truncated = true;
        }

        JSONObject o = new JSONObject();
        o.put("ok", res.code == 0);
        o.put("exitCode", res.code);
        o.put("asRoot", asRoot);
        o.put("durationMs", durationMs);
        o.put("truncated", truncated);
        o.put("output", out);
        return Response.ok(o);
    }

    // ===================== /intent/send =====================
    public static Response handleIntentSend(JSONObject body) throws Exception {
        String mode = body.optString("mode", "activity").trim().toLowerCase(Locale.ROOT);
        String action = body.optString("action", "").trim();
        String uri = body.optString("uri", "").trim();
        String mimeType = body.optString("mimeType", "").trim();
        String pkg = body.optString("packageName", "").trim();
        String component = body.optString("component", "").trim();
        String category = body.optString("category", "").trim();

        if (action.isEmpty() && uri.isEmpty() && component.isEmpty() && pkg.isEmpty()) {
            return Response.error(400, "Provide at least one of action, uri, component, or packageName");
        }

        StringBuilder cmd = new StringBuilder();
        switch (mode) {
            case "broadcast":
                cmd.append("am broadcast");
                break;
            case "service":
                cmd.append("am startservice");
                break;
            case "activity":
            default:
                cmd.append("am start");
                break;
        }

        if (!action.isEmpty()) {
            cmd.append(" -a ").append(shellQuote(action));
        } else if (!uri.isEmpty() && "activity".equals(mode)) {
            cmd.append(" -a android.intent.action.VIEW");
        }
        if (!uri.isEmpty()) cmd.append(" -d ").append(shellQuote(uri));
        if (!mimeType.isEmpty()) cmd.append(" -t ").append(shellQuote(mimeType));
        if (!pkg.isEmpty()) cmd.append(" -p ").append(shellQuote(pkg));
        if (!component.isEmpty()) cmd.append(" -n ").append(shellQuote(component));
        if (!category.isEmpty()) cmd.append(" -c ").append(shellQuote(category));
        if (body.has("flags") && !body.isNull("flags")) {
            cmd.append(" -f ").append(body.optInt("flags", 0));
        }

        JSONObject extras = body.optJSONObject("extras");
        if (extras != null) {
            java.util.Iterator<String> keys = extras.keys();
            while (keys.hasNext()) {
                String k = keys.next();
                Object v = extras.opt(k);
                if (v == null || v == JSONObject.NULL) continue;
                if (v instanceof Boolean) {
                    cmd.append(" --ez ").append(shellQuote(k)).append(" ").append(((Boolean) v) ? "true" : "false");
                } else if (v instanceof Integer) {
                    cmd.append(" --ei ").append(shellQuote(k)).append(" ").append(v);
                } else if (v instanceof Long) {
                    cmd.append(" --el ").append(shellQuote(k)).append(" ").append(v);
                } else if (v instanceof Double || v instanceof Float) {
                    cmd.append(" --ef ").append(shellQuote(k)).append(" ").append(v);
                } else {
                    cmd.append(" --es ").append(shellQuote(k)).append(" ").append(shellQuote(String.valueOf(v)));
                }
            }
        }

        ExecResult res = sh(cmd.toString(), 8000);
        if ("activity".equals(mode)) {
            Thread.sleep(250);
        }
        JSONObject o = new JSONObject();
        o.put("ok", res.code == 0 && !res.output.contains("Error:"));
        o.put("mode", mode);
        o.put("exitCode", res.code);
        o.put("output", res.output.trim());
        if ("activity".equals(mode)) {
            o.put("foreground", getForegroundInfo());
        }
        return Response.ok(o);
    }

    // ===================== /app/return-session (Root) =====================
    public static ExecResult bringKaliCodeToFrontRoot(String sessionId, String workspaceId) throws Exception {
        StringBuilder cmd = new StringBuilder();
        cmd.append("am start --activity-single-top --activity-reorder-to-front -n ")
           .append(APP_PKG).append("/.MainActivity");
        if (sessionId != null && !sessionId.trim().isEmpty()) {
            cmd.append(" --es kalicode_session_id ").append(shellQuote(sessionId.trim()));
        }
        if (workspaceId != null && !workspaceId.trim().isEmpty()) {
            cmd.append(" --es kalicode_workspace_id ").append(shellQuote(workspaceId.trim()));
        }
        return sh(cmd.toString(), 5000);
    }

    private static String toKaliHostPath(String kaliPath) {
        String candidate;
        if (kaliPath.startsWith(KALI_ROOT)) candidate = kaliPath;
        else if (kaliPath.startsWith("/")) candidate = KALI_ROOT + kaliPath;
        else candidate = KALI_ROOT + "/home/dev/" + kaliPath;
        try {
            String canon = new File(candidate).getCanonicalPath();
            String rootCanon = new File(KALI_ROOT).getCanonicalPath();
            if (canon.equals(rootCanon) || canon.startsWith(rootCanon + File.separator)) {
                return canon;
            }
        } catch (Exception ignored) {
        }
        return KALI_ROOT + "/home/dev/.kalicode/exchange";
    }

    private static String resolveHostOrKaliPath(String rawPath) {
        if (rawPath.startsWith("/sdcard") || rawPath.startsWith("/storage/") || rawPath.startsWith("/data/")) {
            return rawPath;
        }
        return toKaliHostPath(rawPath);
    }

    private static boolean isTruthy(String v) {
        String s = v == null ? "" : v.trim().toLowerCase(Locale.ROOT);
        return "true".equals(s) || "1".equals(s) || "on".equals(s) || "yes".equals(s) || "enable".equals(s);
    }

    private static int parseIntRegex(String text, String regex, int fallback) {
        Matcher m = Pattern.compile(regex).matcher(text);
        if (m.find()) {
            try { return Integer.parseInt(m.group(1)); } catch (NumberFormatException ignored) {}
        }
        return fallback;
    }

    private static long parseLongRegex(String text, String regex, long fallback) {
        Matcher m = Pattern.compile(regex).matcher(text);
        if (m.find()) {
            try { return Long.parseLong(m.group(1)); } catch (NumberFormatException ignored) {}
        }
        return fallback;
    }

    private static byte[] readBytes(File f, int maxBytes) throws Exception {
        ByteArrayOutputStream baos = new ByteArrayOutputStream();
        try (InputStream is = new FileInputStream(f)) {
            byte[] buf = new byte[16 * 1024];
            int remaining = maxBytes;
            int n;
            while (remaining > 0 && (n = is.read(buf, 0, Math.min(buf.length, remaining))) > 0) {
                baos.write(buf, 0, n);
                remaining -= n;
            }
        }
        return baos.toByteArray();
    }

    private static String readTextFile(File f, int maxBytes) throws Exception {
        return new String(readBytes(f, maxBytes), StandardCharsets.UTF_8);
    }
}
