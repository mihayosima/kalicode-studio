package com.kalicode.mobile.bridge;

import android.app.Notification;
import android.app.RemoteInput;
import android.content.Intent;
import android.content.pm.ApplicationInfo;
import android.content.pm.PackageManager;
import android.os.Bundle;
import android.service.notification.NotificationListenerService;
import android.service.notification.StatusBarNotification;

import org.json.JSONArray;
import org.json.JSONObject;

import java.util.Arrays;
import java.util.Comparator;

/**
 * Channel A NotificationListenerService: reads active status bar notifications
 * and executes dismiss / open / RemoteInput quick-reply actions.
 */
public class KaliNotificationService extends NotificationListenerService {
    private static volatile KaliNotificationService activeInstance = null;

    public static KaliNotificationService getInstance() {
        return activeInstance;
    }

    public static boolean isConnected() {
        return activeInstance != null;
    }

    @Override
    public void onListenerConnected() {
        super.onListenerConnected();
        activeInstance = this;
        KaliBridgeHttpServer.ensureStarted(getApplicationContext());
    }

    @Override
    public void onListenerDisconnected() {
        if (activeInstance == this) {
            activeInstance = null;
        }
        super.onListenerDisconnected();
    }

    private final java.util.Map<String, String> appLabelCache = new java.util.concurrent.ConcurrentHashMap<>();

    public JSONObject listActiveNotifications(String packageFilter, int limit) throws Exception {
        StatusBarNotification[] sbns;
        try {
            sbns = getActiveNotifications();
        } catch (SecurityException se) {
            JSONObject err = new JSONObject();
            err.put("ok", false);
            err.put("error", "Notification listener permission revoked: " + se.getMessage());
            return err;
        }
        if (sbns == null) sbns = new StatusBarNotification[0];
        Arrays.sort(sbns, Comparator.comparingLong(StatusBarNotification::getPostTime).reversed());

        PackageManager pm = getPackageManager();
        JSONArray arr = new JSONArray();
        int cap = Math.max(1, Math.min(100, limit));

        for (StatusBarNotification sbn : sbns) {
            if (arr.length() >= cap) break;
            String pkg = sbn.getPackageName();
            if (packageFilter != null && !packageFilter.isEmpty() && !pkg.contains(packageFilter)) {
                continue;
            }
            Notification n = sbn.getNotification();
            Bundle extras = n != null ? n.extras : null;

            String title = extras != null ? charSeqToString(extras.getCharSequence(Notification.EXTRA_TITLE)) : "";
            String text = extras != null ? charSeqToString(extras.getCharSequence(Notification.EXTRA_TEXT)) : "";
            String bigText = extras != null ? charSeqToString(extras.getCharSequence(Notification.EXTRA_BIG_TEXT)) : "";
            String subText = extras != null ? charSeqToString(extras.getCharSequence(Notification.EXTRA_SUB_TEXT)) : "";

            String appName = appLabelCache.get(pkg);
            if (appName == null) {
                appName = pkg;
                try {
                    ApplicationInfo ai = pm.getApplicationInfo(pkg, 0);
                    CharSequence label = pm.getApplicationLabel(ai);
                    if (label != null) appName = label.toString();
                } catch (Exception ignored) {
                }
                appLabelCache.put(pkg, appName);
            }

            JSONArray actionsArr = new JSONArray();
            if (n != null && n.actions != null) {
                for (int i = 0; i < n.actions.length; i++) {
                    Notification.Action act = n.actions[i];
                    JSONObject ao = new JSONObject();
                    ao.put("index", i);
                    ao.put("title", act.title != null ? act.title.toString() : "");
                    RemoteInput[] inputs = act.getRemoteInputs();
                    ao.put("canReply", inputs != null && inputs.length > 0);
                    actionsArr.put(ao);
                }
            }

            JSONObject item = new JSONObject();
            item.put("key", sbn.getKey());
            item.put("packageName", pkg);
            item.put("appName", appName);
            item.put("postTime", sbn.getPostTime());
            item.put("ongoing", sbn.isOngoing());
            item.put("clearable", sbn.isClearable());
            if (!title.isEmpty()) item.put("title", title);
            if (!text.isEmpty()) item.put("text", text);
            if (!bigText.isEmpty() && !bigText.equals(text)) item.put("bigText", bigText);
            if (!subText.isEmpty()) item.put("subText", subText);
            if (actionsArr.length() > 0) item.put("actions", actionsArr);
            arr.put(item);
        }

        JSONObject o = new JSONObject();
        o.put("ok", true);
        o.put("count", arr.length());
        o.put("notifications", arr);
        return o;
    }

    public JSONObject performNotificationAction(String key, String action, String replyText, int actionIndex) throws Exception {
        if (key == null || key.isEmpty()) {
            JSONObject err = new JSONObject();
            err.put("ok", false);
            err.put("error", "notification key is required");
            return err;
        }

        if ("dismiss".equalsIgnoreCase(action)) {
            cancelNotification(key);
            JSONObject o = new JSONObject();
            o.put("ok", true);
            o.put("action", "dismiss");
            return o;
        }

        StatusBarNotification target = null;
        StatusBarNotification[] sbns = getActiveNotifications();
        if (sbns != null) {
            for (StatusBarNotification sbn : sbns) {
                if (key.equals(sbn.getKey())) {
                    target = sbn;
                    break;
                }
            }
        }
        if (target == null) {
            JSONObject err = new JSONObject();
            err.put("ok", false);
            err.put("error", "Notification not found (may already be dismissed)");
            return err;
        }

        Notification n = target.getNotification();
        if ("open".equalsIgnoreCase(action)) {
            if (n != null && n.contentIntent != null) {
                n.contentIntent.send();
                JSONObject o = new JSONObject();
                o.put("ok", true);
                o.put("action", "open");
                return o;
            }
            JSONObject err = new JSONObject();
            err.put("ok", false);
            err.put("error", "Notification has no contentIntent");
            return err;
        }

        if ("reply".equalsIgnoreCase(action)) {
            if (n == null || n.actions == null) {
                JSONObject err = new JSONObject();
                err.put("ok", false);
                err.put("error", "Notification has no reply actions");
                return err;
            }
            Notification.Action replyAct = null;
            if (actionIndex >= 0 && actionIndex < n.actions.length) {
                replyAct = n.actions[actionIndex];
            } else {
                for (Notification.Action a : n.actions) {
                    if (a.getRemoteInputs() != null && a.getRemoteInputs().length > 0) {
                        replyAct = a;
                        break;
                    }
                }
            }
            if (replyAct == null || replyAct.getRemoteInputs() == null || replyAct.getRemoteInputs().length == 0) {
                JSONObject err = new JSONObject();
                err.put("ok", false);
                err.put("error", "No RemoteInput action available on this notification");
                return err;
            }
            Intent fillIn = new Intent();
            Bundle results = new Bundle();
            for (RemoteInput ri : replyAct.getRemoteInputs()) {
                results.putCharSequence(ri.getResultKey(), replyText);
            }
            RemoteInput.addResultsToIntent(replyAct.getRemoteInputs(), fillIn, results);
            if (replyAct.actionIntent == null) {
                JSONObject err = new JSONObject();
                err.put("ok", false);
                err.put("error", "Reply action has no PendingIntent");
                return err;
            }
            replyAct.actionIntent.send(this, 0, fillIn);

            JSONObject o = new JSONObject();
            o.put("ok", true);
            o.put("action", "reply");
            return o;
        }

        if ("action".equalsIgnoreCase(action)) {
            if (n != null && n.actions != null && actionIndex >= 0 && actionIndex < n.actions.length) {
                if (n.actions[actionIndex].actionIntent == null) {
                    JSONObject err = new JSONObject();
                    err.put("ok", false);
                    err.put("error", "Notification action has no PendingIntent");
                    return err;
                }
                n.actions[actionIndex].actionIntent.send();
                JSONObject o = new JSONObject();
                o.put("ok", true);
                o.put("action", "action");
                o.put("actionIndex", actionIndex);
                return o;
            }
        }

        JSONObject err = new JSONObject();
        err.put("ok", false);
        err.put("error", "Unsupported notification action: " + action);
        return err;
    }

    private String charSeqToString(CharSequence cs) {
        return cs == null ? "" : cs.toString().trim();
    }
}
