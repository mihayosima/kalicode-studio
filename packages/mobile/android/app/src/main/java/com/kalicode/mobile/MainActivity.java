package com.kalicode.mobile;

import android.content.Intent;
import android.graphics.Color;
import android.graphics.Rect;
import android.os.Build;
import android.os.Bundle;
import android.view.View;
import android.view.Window;
import android.view.WindowManager;

import androidx.core.view.WindowCompat;
import androidx.core.view.WindowInsetsCompat;
import androidx.core.view.WindowInsetsControllerCompat;

import com.getcapacitor.BridgeActivity;
import com.kalicode.mobile.bridge.KaliBridgeHttpServer;

/**
 * Single-owner Android Window / SystemBars / IME controller.
 *
 * Capacitor 9's built-in SystemBars insets handler is disabled in capacitor.config.ts
 * (SystemBars.insetsHandling = "disable") so it never sets sticky padding on DecorView on API 29.
 * We also avoid legacy WindowManager.LayoutParams.FLAG_FULLSCREEN so Android's native
 * adjustResize works cleanly without AndroidBug5497, with a lightweight overlap guard on
 * android.R.id.content as fallback.
 */
public class MainActivity extends BridgeActivity {
    public static volatile boolean immersiveFullscreen = true;
    public static volatile boolean currentDarkTheme = true;

    private final Rect visibleFrame = new Rect();
    private final int[] contentLoc = new int[2];

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        registerPlugin(KaliBridgePlugin.class);
        super.onCreate(savedInstanceState);

        Window window = getWindow();
        WindowCompat.setDecorFitsSystemWindows(window, true);
        window.clearFlags(WindowManager.LayoutParams.FLAG_FULLSCREEN);

        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
            WindowManager.LayoutParams lp = window.getAttributes();
            lp.layoutInDisplayCutoutMode = WindowManager.LayoutParams.LAYOUT_IN_DISPLAY_CUTOUT_MODE_SHORT_EDGES;
            window.setAttributes(lp);
        }

        // Ensure DecorView never carries stale padding
        window.getDecorView().setPadding(0, 0, 0, 0);

        applySystemBarAppearance(currentDarkTheme, immersiveFullscreen);
        installImeOverlapGuard();
        KaliBridgeHttpServer.ensureStarted(getApplicationContext());
        handleSessionReturnIntent(getIntent());
    }

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        setIntent(intent);
        handleSessionReturnIntent(intent);
    }

    private void handleSessionReturnIntent(Intent intent) {
        if (intent == null) return;
        String sessionId = intent.getStringExtra("kalicode_session_id");
        String workspaceId = intent.getStringExtra("kalicode_workspace_id");
        if (sessionId != null && !sessionId.trim().isEmpty()) {
            KaliBridgePlugin.dispatchOpenSession(
                    sessionId.trim(),
                    workspaceId != null ? workspaceId.trim() : ""
            );
            intent.removeExtra("kalicode_session_id");
            intent.removeExtra("kalicode_workspace_id");
        }
    }

    /**
     * Fallback IME guard on android.R.id.content:
     * - When native adjustResize resizes contentRoot properly, overlap == 0 (no double-padding).
     * - When status bar hiding suppresses adjustResize, applies exact overlap as bottom padding
     *   and immediately clears back to 0 when the IME closes.
     */
    private android.view.ViewTreeObserver.OnGlobalLayoutListener imeLayoutListener;

    private void installImeOverlapGuard() {
        final View decor = getWindow().getDecorView();
        final View contentRoot = findViewById(android.R.id.content);
        if (decor == null || contentRoot == null) return;

        imeLayoutListener = () -> {
            if (decor.getPaddingBottom() != 0) {
                decor.setPadding(0, 0, 0, 0);
            }
            decor.getWindowVisibleDisplayFrame(visibleFrame);
            contentRoot.getLocationOnScreen(contentLoc);
            int rootHeight = decor.getHeight();
            if (rootHeight <= 0) return;

            int contentBottom = contentLoc[1] + contentRoot.getHeight();
            int overlap = Math.max(0, contentBottom - visibleFrame.bottom);
            int targetPadding = overlap > rootHeight / 6 ? overlap : 0;
            if (contentRoot.getPaddingBottom() != targetPadding) {
                contentRoot.setPadding(0, 0, 0, targetPadding);
            }
        };
        decor.getViewTreeObserver().addOnGlobalLayoutListener(imeLayoutListener);
    }

    @Override
    public void onDestroy() {
        if (imeLayoutListener != null) {
            View decor = getWindow().getDecorView();
            if (decor != null && decor.getViewTreeObserver().isAlive()) {
                decor.getViewTreeObserver().removeOnGlobalLayoutListener(imeLayoutListener);
            }
            imeLayoutListener = null;
        }
        super.onDestroy();
    }

    @Override
    public void onWindowFocusChanged(boolean hasFocus) {
        super.onWindowFocusChanged(hasFocus);
        if (hasFocus) {
            applySystemBarAppearance(currentDarkTheme, immersiveFullscreen);
        }
    }

    @Override
    @SuppressWarnings("deprecation")
    public void onBackPressed() {
        if (KaliBridgePlugin.dispatchHardwareBack()) {
            return;
        }
        super.onBackPressed();
    }

    public void applySystemBarAppearance(boolean dark, boolean fullscreen) {
        currentDarkTheme = dark;
        immersiveFullscreen = fullscreen;
        runOnUiThread(() -> {
            try {
                Window window = getWindow();
                View decor = window.getDecorView();
                int bgColor = dark ? Color.parseColor("#0B0D10") : Color.parseColor("#F5F6F8");

                window.clearFlags(WindowManager.LayoutParams.FLAG_FULLSCREEN);
                window.setStatusBarColor(bgColor);
                window.setNavigationBarColor(bgColor);
                decor.setBackgroundColor(bgColor);

                WindowInsetsControllerCompat controller = WindowCompat.getInsetsController(window, decor);
                if (controller != null) {
                    controller.setAppearanceLightStatusBars(!dark);
                    controller.setAppearanceLightNavigationBars(!dark);
                    controller.setSystemBarsBehavior(
                            WindowInsetsControllerCompat.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE
                    );
                    if (fullscreen) {
                        controller.hide(WindowInsetsCompat.Type.statusBars());
                    } else {
                        controller.show(WindowInsetsCompat.Type.statusBars());
                    }
                }
            } catch (Exception ignored) {
            }
        });
    }
}
