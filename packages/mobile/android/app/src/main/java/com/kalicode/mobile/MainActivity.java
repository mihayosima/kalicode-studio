package com.kalicode.mobile;

import android.graphics.Color;
import android.os.Build;
import android.os.Bundle;
import android.view.View;
import android.view.Window;
import android.view.WindowManager;

import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {
    public static volatile boolean immersiveFullscreen = true;
    public static volatile boolean currentDarkTheme = true;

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
}
