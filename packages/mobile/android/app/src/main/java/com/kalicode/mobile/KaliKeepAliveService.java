package com.kalicode.mobile;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Intent;
import android.os.Build;
import android.os.IBinder;

import androidx.annotation.Nullable;
import androidx.core.app.NotificationCompat;

import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;

import com.kalicode.mobile.bridge.KaliBridgeHttpServer;

public class KaliKeepAliveService extends Service {
    public static final String CHANNEL_ID = "kalicode_keepalive";
    public static final String ACTION_STOP_ALL = "com.kalicode.mobile.ACTION_STOP_ALL";
    private static final int NOTIFICATION_ID = 8787;

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        if (intent != null && ACTION_STOP_ALL.equals(intent.getAction())) {
            postLoopbackAsync("http://127.0.0.1:8787/api/runtime/kill-all-local", "{}");
            stopForeground(true);
            stopSelf();
            return START_NOT_STICKY;
        }

        String title = intent != null && intent.hasExtra("title")
                ? intent.getStringExtra("title")
                : "KaliCode 运行中";
        String text = intent != null && intent.hasExtra("text")
                ? intent.getStringExtra("text")
                : "保持本机连接，点下方可随时停止全部后台任务";

        createNotificationChannel();

        int piFlags = PendingIntent.FLAG_UPDATE_CURRENT | (Build.VERSION.SDK_INT >= 23 ? PendingIntent.FLAG_IMMUTABLE : 0);

        Intent launchIntent = new Intent(this, MainActivity.class);
        launchIntent.setFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP | Intent.FLAG_ACTIVITY_CLEAR_TOP);
        PendingIntent contentPi = PendingIntent.getActivity(this, 0, launchIntent, piFlags);

        Intent stopIntent = new Intent(this, KaliKeepAliveService.class);
        stopIntent.setAction(ACTION_STOP_ALL);
        PendingIntent stopPi = PendingIntent.getService(this, 1, stopIntent, piFlags);

        Notification notification = new NotificationCompat.Builder(this, CHANNEL_ID)
                .setContentTitle(title)
                .setContentText(text)
                .setSmallIcon(R.mipmap.ic_launcher)
                .setContentIntent(contentPi)
                .addAction(0, "停止全部任务", stopPi)
                .setOngoing(true)
                .setPriority(NotificationCompat.PRIORITY_LOW)
                .build();

        startForeground(NOTIFICATION_ID, notification);
        KaliBridgeHttpServer.ensureStarted(getApplicationContext());
        return START_STICKY;
    }

    @Override
    public void onTaskRemoved(Intent rootIntent) {
        super.onTaskRemoved(rootIntent);
        // Notify daemon that user swiped the app away (honors kill-on-close background policy)
        postLoopbackAsync("http://127.0.0.1:8787/api/runtime/client-lifecycle", "{\"event\":\"task-removed\"}");
    }

    private void postLoopbackAsync(String urlStr, String jsonBody) {
        Thread t = new Thread(() -> {
            HttpURLConnection conn = null;
            try {
                URL url = new URL(urlStr);
                conn = (HttpURLConnection) url.openConnection();
                conn.setConnectTimeout(1500);
                conn.setReadTimeout(2000);
                conn.setRequestMethod("POST");
                conn.setRequestProperty("Content-Type", "application/json");
                conn.setDoOutput(true);
                try (OutputStream os = conn.getOutputStream()) {
                    os.write(jsonBody.getBytes(StandardCharsets.UTF_8));
                }
                conn.getResponseCode();
            } catch (Exception ignored) {
            } finally {
                if (conn != null) conn.disconnect();
            }
        });
        t.start();
    }

    private void createNotificationChannel() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            NotificationChannel channel = new NotificationChannel(
                    CHANNEL_ID,
                    "KaliCode 后台保活",
                    NotificationManager.IMPORTANCE_LOW
            );
            channel.setDescription("切去 Chrome 预览时保持本机连接，并支持下拉一键停止任务");
            NotificationManager manager = getSystemService(NotificationManager.class);
            if (manager != null) {
                manager.createNotificationChannel(channel);
            }
        }
    }

    @Nullable
    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }
}
