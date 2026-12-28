package com.kalicode.mobile.bridge;

import android.accessibilityservice.AccessibilityService;
import android.accessibilityservice.GestureDescription;
import android.content.ClipData;
import android.content.ClipboardManager;
import android.content.Context;
import android.graphics.Path;
import android.graphics.Rect;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.util.DisplayMetrics;
import android.view.WindowManager;
import android.view.accessibility.AccessibilityEvent;
import android.view.accessibility.AccessibilityNodeInfo;

import org.json.JSONArray;
import org.json.JSONObject;

import java.util.ArrayList;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;

/**
 * Channel A AccessibilityService: provides pruned AX tree snapshots,
 * gesture-based tap/swipe, native UTF-8 text injection, and wait-for-element loops.
 */
public class KaliAccessibilityService extends AccessibilityService {
    private static volatile KaliAccessibilityService activeInstance = null;
    private static volatile String lastForegroundPackage = "";
    private static volatile String lastForegroundClass = "";

    private volatile Map<Integer, SnapshotNode> lastSnapshot = java.util.Collections.emptyMap();
    private final Handler mainHandler = new Handler(Looper.getMainLooper());

    public static class SnapshotNode {
        public final int id;
        public final String cls;
        public final String text;
        public final String desc;
        public final String resId;
        public final Rect bounds;
        public final boolean clickable;
        public final boolean longClickable;
        public final boolean editable;
        public final boolean scrollable;
        public final boolean checkable;
        public final boolean checked;
        public final boolean focused;
        public final boolean enabled;

        public SnapshotNode(
                int id, String cls, String text, String desc, String resId, Rect bounds,
                boolean clickable, boolean longClickable, boolean editable, boolean scrollable,
                boolean checkable, boolean checked, boolean focused, boolean enabled
        ) {
            this.id = id;
            this.cls = cls;
            this.text = text;
            this.desc = desc;
            this.resId = resId;
            this.bounds = bounds;
            this.clickable = clickable;
            this.longClickable = longClickable;
            this.editable = editable;
            this.scrollable = scrollable;
            this.checkable = checkable;
            this.checked = checked;
            this.focused = focused;
            this.enabled = enabled;
        }
    }

    public static KaliAccessibilityService getInstance() {
        return activeInstance;
    }

    public static boolean isConnected() {
        return activeInstance != null;
    }

    public static String getLastForegroundPackage() {
        return lastForegroundPackage;
    }

    @Override
    protected void onServiceConnected() {
        super.onServiceConnected();
        activeInstance = this;
        KaliBridgeHttpServer.ensureStarted(getApplicationContext());
    }

    @Override
    public void onAccessibilityEvent(AccessibilityEvent event) {
        if (event == null) return;
        if (event.getEventType() == AccessibilityEvent.TYPE_WINDOW_STATE_CHANGED) {
            if (event.getPackageName() != null) {
                lastForegroundPackage = event.getPackageName().toString();
            }
            if (event.getClassName() != null) {
                lastForegroundClass = event.getClassName().toString();
            }
        }
    }

    @Override
    public void onInterrupt() {
        // no-op
    }

    @Override
    public void onDestroy() {
        if (activeInstance == this) {
            activeInstance = null;
        }
        super.onDestroy();
    }

    public int[] getScreenDimensions() {
        try {
            WindowManager wm = (WindowManager) getSystemService(Context.WINDOW_SERVICE);
            if (wm != null) {
                DisplayMetrics dm = new DisplayMetrics();
                wm.getDefaultDisplay().getRealMetrics(dm);
                if (dm.widthPixels > 0 && dm.heightPixels > 0) {
                    return new int[]{dm.widthPixels, dm.heightPixels};
                }
            }
        } catch (Exception ignored) {
        }
        return new int[]{1440, 3120};
    }

    /**
     * Captures and prunes the active window's Accessibility tree into compact JSON nodes.
     */
    public JSONObject capturePrunedTree(int maxNodes) throws Exception {
        AccessibilityNodeInfo root = getRootInActiveWindow();
        JSONObject out = new JSONObject();
        int[] wh = getScreenDimensions();
        out.put("screenWidth", wh[0]);
        out.put("screenHeight", wh[1]);

        if (root == null) {
            out.put("ok", false);
            out.put("error", "No active accessibility root window (screen may be off or transitioning)");
            out.put("packageName", lastForegroundPackage);
            out.put("nodes", new JSONArray());
            return out;
        }

        String pkg = root.getPackageName() != null ? root.getPackageName().toString() : lastForegroundPackage;
        lastForegroundPackage = pkg;

        List<SnapshotNode> collected = new ArrayList<>();
        try {
            walkAndPrune(root, collected, wh[0], wh[1], Math.max(10, Math.min(200, maxNodes)), 0);
        } finally {
            safeRecycle(root);
        }

        Map<Integer, SnapshotNode> nextSnapshot = new java.util.HashMap<>(collected.size());
        JSONArray nodesArr = new JSONArray();
        for (SnapshotNode sn : collected) {
            nextSnapshot.put(sn.id, sn);
            JSONObject n = new JSONObject();
            n.put("id", sn.id);
            n.put("cls", sn.cls);
            if (!sn.text.isEmpty()) n.put("text", sn.text);
            if (!sn.desc.isEmpty()) n.put("desc", sn.desc);
            if (!sn.resId.isEmpty()) n.put("resId", sn.resId);
            JSONArray b = new JSONArray();
            b.put(sn.bounds.left);
            b.put(sn.bounds.top);
            b.put(sn.bounds.right);
            b.put(sn.bounds.bottom);
            n.put("bounds", b);
            JSONArray c = new JSONArray();
            c.put(sn.bounds.centerX());
            c.put(sn.bounds.centerY());
            n.put("center", c);

            List<String> flags = new ArrayList<>();
            if (sn.clickable) flags.add("click");
            if (sn.longClickable) flags.add("long");
            if (sn.editable) flags.add("edit");
            if (sn.scrollable) flags.add("scroll");
            if (sn.checkable) flags.add(sn.checked ? "checked" : "unchecked");
            if (sn.focused) flags.add("focused");
            if (!sn.enabled) flags.add("disabled");
            if (!flags.isEmpty()) {
                n.put("flags", new JSONArray(flags));
            }
            nodesArr.put(n);
        }
        lastSnapshot = java.util.Collections.unmodifiableMap(nextSnapshot);

        out.put("ok", true);
        out.put("packageName", pkg);
        out.put("activityHint", lastForegroundClass);
        out.put("nodeCount", collected.size());
        out.put("nodes", nodesArr);
        return out;
    }

    private void walkAndPrune(
            AccessibilityNodeInfo node,
            List<SnapshotNode> out,
            int screenW,
            int screenH,
            int maxNodes,
            int depth
    ) {
        if (node == null || out.size() >= maxNodes || depth > 40) return;
        if (!node.isVisibleToUser()) return;

        Rect r = new Rect();
        node.getBoundsInScreen(r);
        if (r.width() <= 0 || r.height() <= 0) return;
        if (r.right <= 0 || r.bottom <= 0 || r.left >= screenW || r.top >= screenH) return;

        // Clamp bounds to screen
        r.left = Math.max(0, r.left);
        r.top = Math.max(0, r.top);
        r.right = Math.min(screenW, r.right);
        r.bottom = Math.min(screenH, r.bottom);

        String text = node.getText() != null ? node.getText().toString().trim() : "";
        String desc = node.getContentDescription() != null ? node.getContentDescription().toString().trim() : "";
        String rawResId = node.getViewIdResourceName() != null ? node.getViewIdResourceName() : "";
        String resId = shortenResId(rawResId);
        String rawCls = node.getClassName() != null ? node.getClassName().toString() : "";
        String cls = shortenClassName(rawCls);

        boolean clickable = node.isClickable();
        boolean longClickable = node.isLongClickable();
        boolean editable = node.isEditable();
        boolean scrollable = node.isScrollable();
        boolean checkable = node.isCheckable();
        boolean checked = node.isChecked();
        boolean focused = node.isFocused();
        boolean enabled = node.isEnabled();

        boolean hasSemanticText = !text.isEmpty() || !desc.isEmpty();
        boolean isInteractive = clickable || editable || checkable || scrollable;
        boolean isRootContainer = (r.width() >= screenW - 4 && r.height() >= screenH - 120) && !hasSemanticText && !editable;

        if ((hasSemanticText || isInteractive) && !isRootContainer) {
            if (text.length() > 160) text = text.substring(0, 160) + "…";
            if (desc.length() > 120) desc = desc.substring(0, 120) + "…";
            int id = out.size() + 1;
            out.add(new SnapshotNode(
                    id, cls, text, desc, resId, r,
                    clickable, longClickable, editable, scrollable,
                    checkable, checked, focused, enabled
            ));
        }

        int childCount = node.getChildCount();
        for (int i = 0; i < childCount && out.size() < maxNodes; i++) {
            AccessibilityNodeInfo child = node.getChild(i);
            if (child != null) {
                try {
                    walkAndPrune(child, out, screenW, screenH, maxNodes, depth + 1);
                } finally {
                    safeRecycle(child);
                }
            }
        }
    }

    /**
     * Taps by nodeId, text, resourceId, or (x,y) coordinates.
     */
    public JSONObject tap(JSONObject args) throws Exception {
        int nodeId = args.optInt("nodeId", -1);
        String text = args.optString("text", "").trim();
        String resId = args.optString("resourceId", "").trim();
        String mode = args.optString("mode", "click").trim().toLowerCase(Locale.ROOT);
        boolean normalized = args.optBoolean("normalized", false);

        int[] wh = getScreenDimensions();
        int targetX = -1;
        int targetY = -1;
        String matchedBy = "";

        if (nodeId > 0) {
            SnapshotNode sn = lastSnapshot.get(nodeId);
            if (sn == null) {
                // Refresh tree once if snapshot stale
                capturePrunedTree(120);
                sn = lastSnapshot.get(nodeId);
            }
            if (sn != null) {
                if ("click".equals(mode) || "longclick".equals(mode) || "long".equals(mode)) {
                    AccessibilityNodeInfo live = findLiveNodeByBoundsOrMeta(sn);
                    if (live != null) {
                        try {
                            AccessibilityNodeInfo actionable = findActionableAncestor(live, "click".equals(mode));
                            if (actionable != null) {
                                boolean performed = actionable.performAction(
                                        "click".equals(mode) ? AccessibilityNodeInfo.ACTION_CLICK : AccessibilityNodeInfo.ACTION_LONG_CLICK
                                );
                                Rect r = new Rect();
                                actionable.getBoundsInScreen(r);
                                if (actionable != live) safeRecycle(actionable);
                                if (performed) {
                                    JSONObject ok = new JSONObject();
                                    ok.put("ok", true);
                                    ok.put("channel", "A");
                                    ok.put("method", "accessibility_action");
                                    ok.put("matchedBy", "nodeId:#" + nodeId);
                                    ok.put("x", r.centerX());
                                    ok.put("y", r.centerY());
                                    return ok;
                                }
                            }
                        } finally {
                            safeRecycle(live);
                        }
                    }
                }
                targetX = sn.bounds.centerX();
                targetY = sn.bounds.centerY();
                matchedBy = "nodeId:#" + nodeId;
            }
        }

        if (targetX < 0 && (!text.isEmpty() || !resId.isEmpty())) {
            AccessibilityNodeInfo matched = findLiveNode(text, resId, false);
            if (matched != null) {
                try {
                    if ("click".equals(mode) || "longclick".equals(mode) || "long".equals(mode)) {
                        AccessibilityNodeInfo actionable = findActionableAncestor(matched, "click".equals(mode));
                        if (actionable != null) {
                            boolean performed = actionable.performAction(
                                    "click".equals(mode) ? AccessibilityNodeInfo.ACTION_CLICK : AccessibilityNodeInfo.ACTION_LONG_CLICK
                            );
                            Rect r = new Rect();
                            actionable.getBoundsInScreen(r);
                            if (actionable != matched) safeRecycle(actionable);
                            if (performed) {
                                JSONObject ok = new JSONObject();
                                ok.put("ok", true);
                                ok.put("channel", "A");
                                ok.put("method", "accessibility_action");
                                ok.put("matchedBy", !resId.isEmpty() ? "resourceId:" + resId : "text:" + text);
                                ok.put("x", r.centerX());
                                ok.put("y", r.centerY());
                                return ok;
                            }
                        }
                    }
                    Rect r = new Rect();
                    matched.getBoundsInScreen(r);
                    targetX = r.centerX();
                    targetY = r.centerY();
                    matchedBy = !resId.isEmpty() ? "resourceId:" + resId : "text:" + text;
                } finally {
                    safeRecycle(matched);
                }
            }
        }

        if (targetX < 0 && args.has("x") && args.has("y")) {
            double rx = args.optDouble("x", -1);
            double ry = args.optDouble("y", -1);
            if (rx >= 0 && ry >= 0) {
                targetX = normalized ? (int) Math.round(rx * wh[0]) : (int) Math.round(rx);
                targetY = normalized ? (int) Math.round(ry * wh[1]) : (int) Math.round(ry);
                matchedBy = normalized ? "normalized_xy" : "pixel_xy";
            }
        }

        if (targetX < 0 || targetY < 0) {
            JSONObject err = new JSONObject();
            err.put("ok", false);
            err.put("error", "Target UI node not found and no valid coordinates provided");
            return err;
        }

        boolean ok;
        if ("doubleclick".equals(mode) || "double".equals(mode)) {
            ok = performTapGesture(targetX, targetY, 45);
            Thread.sleep(90);
            ok = ok && performTapGesture(targetX, targetY, 45);
        } else if ("longclick".equals(mode) || "long".equals(mode)) {
            ok = performTapGesture(targetX, targetY, 680);
        } else {
            ok = performTapGesture(targetX, targetY, 55);
        }

        JSONObject res = new JSONObject();
        res.put("ok", ok);
        res.put("channel", "A");
        res.put("method", "gesture");
        res.put("mode", mode);
        res.put("matchedBy", matchedBy);
        res.put("x", targetX);
        res.put("y", targetY);
        return res;
    }

    /**
     * Injects UTF-8 text (full Chinese/Unicode support) into target or focused input field.
     */
    public JSONObject inputText(JSONObject args) throws Exception {
        String textToSet = args.optString("text", "");
        int nodeId = args.optInt("nodeId", -1);
        String hintText = args.optString("targetText", "").trim();
        String resId = args.optString("resourceId", "").trim();
        boolean clearFirst = args.optBoolean("clearFirst", false);

        AccessibilityNodeInfo target = null;
        boolean explicitTarget = nodeId > 0 || !hintText.isEmpty() || !resId.isEmpty();
        if (nodeId > 0) {
            SnapshotNode sn = lastSnapshot.get(nodeId);
            if (sn != null) {
                // Tap first so the field is focused, then find live node by bounds/resId
                performTapGesture(sn.bounds.centerX(), sn.bounds.centerY(), 50);
                Thread.sleep(160);
                target = findLiveNodeByBoundsOrMeta(sn);
            }
        } else if (!hintText.isEmpty() || !resId.isEmpty()) {
            target = findLiveNode(hintText, resId, true);
        }

        if (target == null && explicitTarget) {
            JSONObject err = new JSONObject();
            err.put("ok", false);
            err.put("error", nodeId > 0
                    ? ("Specified input nodeId #" + nodeId + " not found")
                    : "Specified editable input target not found");
            return err;
        }

        if (target == null) {
            AccessibilityNodeInfo root = getRootInActiveWindow();
            if (root != null) {
                try {
                    target = root.findFocus(AccessibilityNodeInfo.FOCUS_INPUT);
                    if (target == null) {
                        target = findFirstEditable(root);
                    }
                } finally {
                    safeRecycle(root);
                }
            }
        }

        if (target == null) {
            JSONObject err = new JSONObject();
            err.put("ok", false);
            err.put("error", "No editable input field found on screen");
            return err;
        }

        try {
            target.performAction(AccessibilityNodeInfo.ACTION_FOCUS);
            if (clearFirst) {
                Bundle empty = new Bundle();
                empty.putCharSequence(AccessibilityNodeInfo.ACTION_ARGUMENT_SET_TEXT_CHARSEQUENCE, "");
                target.performAction(AccessibilityNodeInfo.ACTION_SET_TEXT, empty);
            }

            Bundle setArgs = new Bundle();
            setArgs.putCharSequence(AccessibilityNodeInfo.ACTION_ARGUMENT_SET_TEXT_CHARSEQUENCE, textToSet);
            boolean setOk = target.performAction(AccessibilityNodeInfo.ACTION_SET_TEXT, setArgs);
            String method = "ACTION_SET_TEXT";

            if (!setOk) {
                // Fallback to clipboard + ACTION_PASTE only because an editable target WAS genuinely found & focused
                setClipboardSync(textToSet);
                Thread.sleep(80);
                if (clearFirst) {
                    Bundle sel = new Bundle();
                    sel.putInt(AccessibilityNodeInfo.ACTION_ARGUMENT_SELECTION_START_INT, 0);
                    sel.putInt(AccessibilityNodeInfo.ACTION_ARGUMENT_SELECTION_END_INT, 99999);
                    target.performAction(AccessibilityNodeInfo.ACTION_SET_SELECTION, sel);
                }
                setOk = target.performAction(AccessibilityNodeInfo.ACTION_PASTE);
                method = "ACTION_PASTE";
            }

            JSONObject res = new JSONObject();
            res.put("ok", setOk);
            if (!setOk) {
                res.put("clipboardPrepared", true);
            }
            res.put("channel", "A");
            res.put("method", method);
            res.put("length", textToSet.length());
            return res;
        } finally {
            safeRecycle(target);
        }
    }

    /**
     * Performs gesture swipe, or loops swiping until target text appears on screen.
     */
    public JSONObject swipe(JSONObject args) throws Exception {
        int[] wh = getScreenDimensions();
        String direction = args.optString("direction", "").trim().toLowerCase(Locale.ROOT);
        String scrollUntilText = args.optString("scrollUntilText", "").trim();
        int maxSwipes = Math.max(1, Math.min(12, args.optInt("maxSwipes", 5)));
        int durationMs = Math.max(100, Math.min(2500, args.optInt("durationMs", 320)));
        boolean normalized = args.optBoolean("normalized", false);

        if (!scrollUntilText.isEmpty()) {
            String dir = direction.isEmpty() ? "up" : direction;
            for (int i = 0; i <= maxSwipes; i++) {
                AccessibilityNodeInfo found = findLiveNode(scrollUntilText, "", false);
                if (found != null) {
                    Rect r = new Rect();
                    found.getBoundsInScreen(r);
                    safeRecycle(found);
                    JSONObject res = new JSONObject();
                    res.put("ok", true);
                    res.put("found", true);
                    res.put("swipesPerformed", i);
                    res.put("center", new JSONArray().put(r.centerX()).put(r.centerY()));
                    return res;
                }
                if (i < maxSwipes) {
                    int[] pts = directionToPoints(dir, wh[0], wh[1]);
                    performSwipeGesture(pts[0], pts[1], pts[2], pts[3], durationMs);
                    Thread.sleep(450);
                }
            }
            JSONObject res = new JSONObject();
            res.put("ok", false);
            res.put("found", false);
            res.put("swipesPerformed", maxSwipes);
            res.put("error", "Text not found after " + maxSwipes + " swipes: " + scrollUntilText);
            return res;
        }

        int x1, y1, x2, y2;
        if (!direction.isEmpty()) {
            int[] pts = directionToPoints(direction, wh[0], wh[1]);
            x1 = pts[0]; y1 = pts[1]; x2 = pts[2]; y2 = pts[3];
        } else {
            double rx1 = args.optDouble("x1", -1);
            double ry1 = args.optDouble("y1", -1);
            double rx2 = args.optDouble("x2", -1);
            double ry2 = args.optDouble("y2", -1);
            if (rx1 < 0 || ry1 < 0 || rx2 < 0 || ry2 < 0) {
                JSONObject err = new JSONObject();
                err.put("ok", false);
                err.put("error", "Provide direction or x1,y1,x2,y2");
                return err;
            }
            x1 = normalized ? (int) Math.round(rx1 * wh[0]) : (int) Math.round(rx1);
            y1 = normalized ? (int) Math.round(ry1 * wh[1]) : (int) Math.round(ry1);
            x2 = normalized ? (int) Math.round(rx2 * wh[0]) : (int) Math.round(rx2);
            y2 = normalized ? (int) Math.round(ry2 * wh[1]) : (int) Math.round(ry2);
        }

        boolean ok = performSwipeGesture(x1, y1, x2, y2, durationMs);
        JSONObject res = new JSONObject();
        res.put("ok", ok);
        res.put("channel", "A");
        res.put("from", new JSONArray().put(x1).put(y1));
        res.put("to", new JSONArray().put(x2).put(y2));
        return res;
    }

    /**
     * Repeatedly scrolls in scrollDirection (down/up/left/right) until target text/resourceId appears,
     * with end-of-list stagnation detection and optional immediate tap.
     */
    public JSONObject scrollFind(JSONObject args) throws Exception {
        String text = args.optString("text", "").trim();
        String resId = args.optString("resourceId", "").trim();
        if (text.isEmpty() && resId.isEmpty()) {
            JSONObject err = new JSONObject();
            err.put("ok", false);
            err.put("error", "Provide at least one of text or resourceId");
            return err;
        }
        String scrollDir = args.optString("scrollDirection", "down").trim().toLowerCase(Locale.ROOT);
        int maxSwipes = Math.max(1, Math.min(20, args.optInt("maxSwipes", 8)));
        int durationMs = Math.max(120, Math.min(1800, args.optInt("durationMs", 360)));
        int settleMs = Math.max(150, Math.min(2000, args.optInt("settleMs", 420)));
        boolean tapOnFound = args.optBoolean("tap", false);

        // Map semantic scroll direction to finger swipe gesture direction:
        // scrolling DOWN to see lower content = finger swipes UP.
        String swipeDir;
        switch (scrollDir) {
            case "up": swipeDir = "down"; break;
            case "left": swipeDir = "right"; break;
            case "right": swipeDir = "left"; break;
            case "down":
            default: swipeDir = "up"; break;
        }

        int[] wh = getScreenDimensions();
        String prevSig = "";
        int sameCount = 0;

        for (int i = 0; i <= maxSwipes; i++) {
            AccessibilityNodeInfo found = findLiveNode(text, resId, false);
            if (found != null) {
                Rect r = new Rect();
                found.getBoundsInScreen(r);
                String nodeText = found.getText() != null ? found.getText().toString() : "";
                String nodeDesc = found.getContentDescription() != null ? found.getContentDescription().toString() : "";
                String nodeResId = found.getViewIdResourceName() != null ? shortenResId(found.getViewIdResourceName()) : "";
                safeRecycle(found);

                JSONObject res = new JSONObject();
                res.put("ok", true);
                res.put("found", true);
                res.put("swipesPerformed", i);
                res.put("scrollDirection", scrollDir);
                JSONObject matchedNode = new JSONObject();
                if (!nodeText.isEmpty()) matchedNode.put("text", nodeText);
                if (!nodeDesc.isEmpty()) matchedNode.put("desc", nodeDesc);
                if (!nodeResId.isEmpty()) matchedNode.put("resId", nodeResId);
                matchedNode.put("bounds", new JSONArray().put(r.left).put(r.top).put(r.right).put(r.bottom));
                matchedNode.put("center", new JSONArray().put(r.centerX()).put(r.centerY()));
                res.put("node", matchedNode);

                if (tapOnFound) {
                    JSONObject tapArgs = new JSONObject();
                    if (!text.isEmpty()) tapArgs.put("text", text);
                    if (!resId.isEmpty()) tapArgs.put("resourceId", resId);
                    tapArgs.put("x", r.centerX());
                    tapArgs.put("y", r.centerY());
                    JSONObject tapRes = tap(tapArgs);
                    res.put("tapped", tapRes.optBoolean("ok", false));
                    res.put("tapResult", tapRes);
                }
                return res;
            }

            String curSig = captureQuickScreenSignature();
            if (i > 0 && !curSig.isEmpty() && curSig.equals(prevSig)) {
                sameCount++;
                if (sameCount >= 2) {
                    JSONObject res = new JSONObject();
                    res.put("ok", false);
                    res.put("found", false);
                    res.put("reachedEnd", true);
                    res.put("swipesPerformed", i);
                    res.put("scrollDirection", scrollDir);
                    res.put("error", "Reached end of scrollable view without finding target");
                    return res;
                }
            } else {
                sameCount = 0;
            }
            prevSig = curSig;

            if (i < maxSwipes) {
                int[] pts = directionToPoints(swipeDir, wh[0], wh[1]);
                performSwipeGesture(pts[0], pts[1], pts[2], pts[3], durationMs);
                Thread.sleep(settleMs);
            }
        }

        JSONObject res = new JSONObject();
        res.put("ok", false);
        res.put("found", false);
        res.put("reachedEnd", false);
        res.put("swipesPerformed", maxSwipes);
        res.put("scrollDirection", scrollDir);
        res.put("error", "Target not found after " + maxSwipes + " swipes");
        return res;
    }

    private String captureQuickScreenSignature() {
        AccessibilityNodeInfo root = getRootInActiveWindow();
        if (root == null) return "";
        try {
            StringBuilder sb = new StringBuilder();
            collectSigText(root, sb, 0);
            return sb.toString();
        } finally {
            safeRecycle(root);
        }
    }

    private void collectSigText(AccessibilityNodeInfo node, StringBuilder sb, int depth) {
        if (node == null || depth > 24 || sb.length() > 1200 || !node.isVisibleToUser()) return;
        CharSequence t = node.getText();
        if (t != null && t.length() > 0) {
            sb.append(t, 0, Math.min(t.length(), 40)).append('|');
        } else {
            CharSequence d = node.getContentDescription();
            if (d != null && d.length() > 0) {
                sb.append(d, 0, Math.min(d.length(), 40)).append('|');
            }
        }
        int n = node.getChildCount();
        for (int i = 0; i < n && sb.length() <= 1200; i++) {
            AccessibilityNodeInfo c = node.getChild(i);
            if (c != null) {
                try {
                    collectSigText(c, sb, depth + 1);
                } finally {
                    safeRecycle(c);
                }
            }
        }
    }

    /**
     * Polls Accessibility tree until a text/resourceId/packageName appears (or disappears when gone=true).
     */
    public JSONObject waitFor(JSONObject args) throws Exception {
        String text = args.optString("text", "").trim();
        String resId = args.optString("resourceId", "").trim();
        String pkg = args.optString("packageName", "").trim();
        boolean gone = args.optBoolean("gone", false);
        long timeoutMs = Math.max(500, Math.min(20_000, args.optLong("timeoutMs", 6000)));

        long start = System.currentTimeMillis();
        String lastMatchedPkg = "";
        while (System.currentTimeMillis() - start <= timeoutMs) {
            boolean present = false;
            lastMatchedPkg = "";
            if (!pkg.isEmpty()) {
                AccessibilityNodeInfo root = getRootInActiveWindow();
                if (root != null) {
                    String curPkg = root.getPackageName() != null ? root.getPackageName().toString() : "";
                    safeRecycle(root);
                    present = pkg.equals(curPkg);
                    if (present) lastMatchedPkg = curPkg;
                }
            } else {
                AccessibilityNodeInfo node = findLiveNode(text, resId, false);
                if (node != null) {
                    present = true;
                    lastMatchedPkg = node.getPackageName() != null ? node.getPackageName().toString() : "";
                    safeRecycle(node);
                }
            }

            if ((gone && !present) || (!gone && present)) {
                JSONObject ok = new JSONObject();
                ok.put("ok", true);
                ok.put("matched", true);
                ok.put("elapsedMs", System.currentTimeMillis() - start);
                return ok;
            }
            Thread.sleep(250);
        }

        JSONObject timeout = new JSONObject();
        timeout.put("ok", false);
        timeout.put("matched", false);
        timeout.put("elapsedMs", System.currentTimeMillis() - start);
        if (!lastMatchedPkg.isEmpty()) {
            timeout.put("matchedPackage", lastMatchedPkg);
        }
        timeout.put("error", "Timed out waiting for condition");
        return timeout;
    }

    public boolean performNamedGlobalAction(String key) {
        switch (key.toLowerCase(Locale.ROOT)) {
            case "back": return performGlobalAction(GLOBAL_ACTION_BACK);
            case "home": return performGlobalAction(GLOBAL_ACTION_HOME);
            case "recents":
            case "app_switch": return performGlobalAction(GLOBAL_ACTION_RECENTS);
            case "notifications": return performGlobalAction(GLOBAL_ACTION_NOTIFICATIONS);
            case "quick_settings": return performGlobalAction(GLOBAL_ACTION_QUICK_SETTINGS);
            case "power_dialog": return performGlobalAction(GLOBAL_ACTION_POWER_DIALOG);
            case "lock":
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
                    return performGlobalAction(GLOBAL_ACTION_LOCK_SCREEN);
                }
                return false;
            default:
                return false;
        }
    }

    // ===================== Internals =====================
    private int[] directionToPoints(String dir, int w, int h) {
        int cx = w / 2;
        int cy = h / 2;
        switch (dir) {
            case "down":
                return new int[]{cx, (int) (h * 0.25), cx, (int) (h * 0.75)};
            case "left":
                return new int[]{(int) (w * 0.82), cy, (int) (w * 0.18), cy};
            case "right":
                return new int[]{(int) (w * 0.18), cy, (int) (w * 0.82), cy};
            case "up":
            default:
                return new int[]{cx, (int) (h * 0.75), cx, (int) (h * 0.25)};
        }
    }

    private boolean performTapGesture(int x, int y, long durationMs) {
        Path p = new Path();
        p.moveTo(x, y);
        GestureDescription.StrokeDescription stroke = new GestureDescription.StrokeDescription(p, 0, Math.max(20, durationMs));
        GestureDescription gd = new GestureDescription.Builder().addStroke(stroke).build();
        return dispatchGestureSync(gd);
    }

    private boolean performSwipeGesture(int x1, int y1, int x2, int y2, long durationMs) {
        Path p = new Path();
        p.moveTo(x1, y1);
        p.lineTo(x2, y2);
        GestureDescription.StrokeDescription stroke = new GestureDescription.StrokeDescription(p, 0, Math.max(80, durationMs));
        GestureDescription gd = new GestureDescription.Builder().addStroke(stroke).build();
        return dispatchGestureSync(gd);
    }

    private boolean dispatchGestureSync(GestureDescription gd) {
        CountDownLatch latch = new CountDownLatch(1);
        AtomicBoolean completed = new AtomicBoolean(false);
        mainHandler.post(() -> {
            boolean dispatched = dispatchGesture(gd, new GestureResultCallback() {
                @Override
                public void onCompleted(GestureDescription gestureDescription) {
                    completed.set(true);
                    latch.countDown();
                }

                @Override
                public void onCancelled(GestureDescription gestureDescription) {
                    completed.set(false);
                    latch.countDown();
                }
            }, null);
            if (!dispatched) {
                completed.set(false);
                latch.countDown();
            }
        });
        try {
            latch.await(5, TimeUnit.SECONDS);
        } catch (InterruptedException ignored) {
        }
        return completed.get();
    }

    private AccessibilityNodeInfo findLiveNode(String text, String resId, boolean preferEditable) {
        AccessibilityNodeInfo root = getRootInActiveWindow();
        if (root == null) return null;
        try {
            return findLiveNodeRecursive(root, text.toLowerCase(Locale.ROOT), resId.toLowerCase(Locale.ROOT), preferEditable, 0);
        } finally {
            safeRecycle(root);
        }
    }

    private AccessibilityNodeInfo findLiveNodeRecursive(
            AccessibilityNodeInfo node, String textLower, String resIdLower, boolean preferEditable, int depth
    ) {
        if (node == null || depth > 40 || !node.isVisibleToUser()) return null;

        String t = node.getText() != null ? node.getText().toString().trim().toLowerCase(Locale.ROOT) : "";
        String d = node.getContentDescription() != null ? node.getContentDescription().toString().trim().toLowerCase(Locale.ROOT) : "";
        String rid = node.getViewIdResourceName() != null ? node.getViewIdResourceName().toLowerCase(Locale.ROOT) : "";

        boolean resMatch = !resIdLower.isEmpty() && (rid.equals(resIdLower) || rid.endsWith("/" + resIdLower) || rid.contains(resIdLower));
        boolean textMatch = !textLower.isEmpty() && (t.contains(textLower) || d.contains(textLower));

        if ((resMatch || textMatch) && (!preferEditable || node.isEditable())) {
            return AccessibilityNodeInfo.obtain(node);
        }

        int count = node.getChildCount();
        for (int i = 0; i < count; i++) {
            AccessibilityNodeInfo c = node.getChild(i);
            if (c != null) {
                try {
                    AccessibilityNodeInfo hit = findLiveNodeRecursive(c, textLower, resIdLower, preferEditable, depth + 1);
                    if (hit != null) return hit;
                } finally {
                    safeRecycle(c);
                }
            }
        }
        return null;
    }

    private AccessibilityNodeInfo findLiveNodeByBoundsOrMeta(SnapshotNode sn) {
        AccessibilityNodeInfo root = getRootInActiveWindow();
        if (root == null) return null;
        try {
            return findByBoundsRecursive(root, sn, 0);
        } finally {
            safeRecycle(root);
        }
    }

    private AccessibilityNodeInfo findByBoundsRecursive(AccessibilityNodeInfo node, SnapshotNode sn, int depth) {
        if (node == null || depth > 40 || !node.isVisibleToUser()) return null;
        Rect r = new Rect();
        node.getBoundsInScreen(r);
        if (Math.abs(r.centerX() - sn.bounds.centerX()) <= 24
                && Math.abs(r.centerY() - sn.bounds.centerY()) <= 24
                && (node.isEditable() || !sn.editable)) {
            return AccessibilityNodeInfo.obtain(node);
        }
        int count = node.getChildCount();
        for (int i = 0; i < count; i++) {
            AccessibilityNodeInfo c = node.getChild(i);
            if (c != null) {
                try {
                    AccessibilityNodeInfo hit = findByBoundsRecursive(c, sn, depth + 1);
                    if (hit != null) return hit;
                } finally {
                    safeRecycle(c);
                }
            }
        }
        return null;
    }

    private AccessibilityNodeInfo findFirstEditable(AccessibilityNodeInfo node) {
        if (node == null) return null;
        if (node.isVisibleToUser() && node.isEditable()) {
            return AccessibilityNodeInfo.obtain(node);
        }
        for (int i = 0; i < node.getChildCount(); i++) {
            AccessibilityNodeInfo c = node.getChild(i);
            if (c != null) {
                try {
                    AccessibilityNodeInfo hit = findFirstEditable(c);
                    if (hit != null) return hit;
                } finally {
                    safeRecycle(c);
                }
            }
        }
        return null;
    }

    private AccessibilityNodeInfo findActionableAncestor(AccessibilityNodeInfo node, boolean isClick) {
        if (isClick ? node.isClickable() : node.isLongClickable()) {
            return node;
        }
        AccessibilityNodeInfo cur = node.getParent();
        int hops = 0;
        while (cur != null && hops < 4) {
            if (isClick ? cur.isClickable() : cur.isLongClickable()) {
                return cur;
            }
            AccessibilityNodeInfo next = cur.getParent();
            safeRecycle(cur);
            cur = next;
            hops++;
        }
        if (cur != null) safeRecycle(cur);
        return null;
    }

    private void setClipboardSync(String text) {
        CountDownLatch latch = new CountDownLatch(1);
        mainHandler.post(() -> {
            try {
                ClipboardManager cm = (ClipboardManager) getSystemService(Context.CLIPBOARD_SERVICE);
                if (cm != null) {
                    cm.setPrimaryClip(ClipData.newPlainText("kalicode", text));
                }
            } finally {
                latch.countDown();
            }
        });
        try {
            latch.await(2, TimeUnit.SECONDS);
        } catch (InterruptedException ignored) {
        }
    }

    private String shortenClassName(String cls) {
        if (cls == null || cls.isEmpty()) return "";
        int dot = cls.lastIndexOf('.');
        return dot >= 0 ? cls.substring(dot + 1) : cls;
    }

    private String shortenResId(String resId) {
        if (resId == null || resId.isEmpty()) return "";
        int idx = resId.indexOf(":id/");
        return idx >= 0 ? resId.substring(idx + 4) : resId;
    }

    private void safeRecycle(AccessibilityNodeInfo node) {
        try {
            if (node != null) node.recycle();
        } catch (Exception ignored) {
        }
    }
}
