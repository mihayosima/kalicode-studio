package com.kalicode.mobile;

import android.graphics.Color;
import android.graphics.Rect;
import android.os.Build;
import android.os.Bundle;
import android.view.View;
import android.view.ViewGroup;
import android.view.Window;
import android.view.WindowManager;
import android.widget.FrameLayout;

import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {
    public static volatile boolean immersiveFullscreen = true;
    public static volatile boolean currentDarkTheme = true;

    private View contentChild;
    private int usableHeightPrevious = 0;

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        registerPlugin(KaliBridgePlugin.class);
        super.onCreate(savedInstanceState);

        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
            WindowManager.LayoutParams lp = getWindow().getAttributes();
            lp.layoutInDisplayCutoutMode = WindowManager.LayoutParams.LAYOUT_IN_DISPLAY_CUTOUT_MODE_SHORT_EDGES;
            getWindow().setAttributes(lp);
        }

        applySystemBarAppearance(currentDarkTheme, immersiveFullscreen);
        installFullscreenKeyboardResizeFix();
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
                int bgColor = dark ? Color.parseColor("#0B0D10") : Color.parseColor("#F5F6F8");
                window.setStatusBarColor(bgColor);
                window.setNavigationBarColor(bgColor);

                if (fullscreen) {
                    window.addFlags(WindowManager.LayoutParams.FLAG_FULLSCREEN);
                } else {
                    window.clearFlags(WindowManager.LayoutParams.FLAG_FULLSCREEN);
                }

                View decor = window.getDecorView();
                int flags = View.SYSTEM_UI_FLAG_LAYOUT_STABLE;
                if (fullscreen) {
                    flags |= View.SYSTEM_UI_FLAG_FULLSCREEN
                            | View.SYSTEM_UI_FLAG_IMMERSIVE_STICKY
                            | View.SYSTEM_UI_FLAG_LAYOUT_FULLSCREEN;
                }
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M && !dark) {
                    flags |= View.SYSTEM_UI_FLAG_LIGHT_STATUS_BAR;
                }
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O && !dark) {
                    flags |= View.SYSTEM_UI_FLAG_LIGHT_NAVIGATION_BAR;
                }
                decor.setSystemUiVisibility(flags);
            } catch (Exception ignored) {
            }
        });
    }

    /**
     * Fixes Android's classic bug (AndroidBug5497) where adjustResize stops working
     * when FLAG_FULLSCREEN / immersive mode is active, ensuring the bottom composer
     * always rises cleanly above the soft keyboard.
     */
    private void installFullscreenKeyboardResizeFix() {
        FrameLayout content = findViewById(android.R.id.content);
        if (content == null || content.getChildCount() == 0) return;
        contentChild = content.getChildAt(0);
        contentChild.getViewTreeObserver().addOnGlobalLayoutListener(() -> {
            Rect r = new Rect();
            contentChild.getWindowVisibleDisplayFrame(r);
            int usableHeightNow = r.bottom - r.top;
            if (usableHeightNow != usableHeightPrevious) {
                int rootHeight = contentChild.getRootView().getHeight();
                int diff = rootHeight - usableHeightNow;
                ViewGroup.LayoutParams lp = contentChild.getLayoutParams();
                if (diff > rootHeight / 4) {
                    // Keyboard is visible
                    lp.height = usableHeightNow;
                } else {
                    lp.height = ViewGroup.LayoutParams.MATCH_PARENT;
                }
                contentChild.requestLayout();
                usableHeightPrevious = usableHeightNow;
            }
        });
    }
}
