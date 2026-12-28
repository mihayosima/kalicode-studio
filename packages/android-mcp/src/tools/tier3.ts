import { callChannelA, callChannelB } from '../bridgeClient.js';
import type { AndroidCapabilityTool } from '../types.js';
import { jsonText } from '../types.js';
export function createTier3Tools(): AndroidCapabilityTool[] {
    return [
        {
            name: 'android_ui_tap',
            tier: 'tier3-ui-control',
            description: 'Tap, long-press, or double-tap a UI element on screen. Prefer nodeId (from android_ui_observe), text, or resourceId; falls back to (x, y) pixel or normalized (0..1) coordinates.',
            inputSchema: {
                type: 'object',
                properties: {
                    nodeId: { type: 'number', description: 'Integer node id from the latest android_ui_observe snapshot.' },
                    text: { type: 'string', description: 'Visible text or content-desc substring to click.' },
                    resourceId: { type: 'string', description: 'Android view resourceId (full or short name).' },
                    x: { type: 'number', description: 'X coordinate (screen pixels, or 0..1 if normalized=true).' },
                    y: { type: 'number', description: 'Y coordinate (screen pixels, or 0..1 if normalized=true).' },
                    normalized: { type: 'boolean', description: 'Treat x/y as normalized 0..1 fractions of screen size (default false).' },
                    mode: {
                        type: 'string',
                        enum: ['click', 'longClick', 'doubleClick'],
                        description: 'Tap gesture mode (default click).',
                    },
                },
            },
            async execute(args: Record<string, any>) {
                try {
                    const res = await callChannelA('POST', '/ui/tap', args);
                    if (res.ok)
                        return jsonText(res);
                    // Fallback to Channel B when coordinates are provided
                    if (typeof args.x === 'number' && typeof args.y === 'number') {
                        const fb = await callChannelB('POST', '/ui/tap', {
                            x: args.x,
                            y: args.y,
                            normalized: Boolean(args.normalized),
                            mode: args.mode ?? 'click',
                        });
                        return jsonText(fb, !fb.ok);
                    }
                    return jsonText(res, true);
                }
                catch (err) {
                    if (typeof args.x === 'number' && typeof args.y === 'number') {
                        const fb = await callChannelB('POST', '/ui/tap', {
                            x: args.x,
                            y: args.y,
                            normalized: Boolean(args.normalized),
                            mode: args.mode ?? 'click',
                        });
                        return jsonText(fb, !fb.ok);
                    }
                    throw err;
                }
            },
        },
        {
            name: 'android_ui_input',
            tier: 'tier3-ui-control',
            description: 'Type UTF-8 text (full Chinese, English, symbols, emoji support) into a specified nodeId/targetText/resourceId or currently focused input box. Optionally clears existing text and presses Enter.',
            inputSchema: {
                type: 'object',
                required: ['text'],
                properties: {
                    text: { type: 'string', description: 'Text to input.' },
                    nodeId: { type: 'number', description: 'Optional nodeId of the target EditText from android_ui_observe.' },
                    targetText: { type: 'string', description: 'Optional hint/text of target input box.' },
                    resourceId: { type: 'string', description: 'Optional resourceId of target input box.' },
                    clearFirst: { type: 'boolean', description: 'Clear existing text before typing (default false).' },
                    submitEnter: { type: 'boolean', description: 'Send Enter keyevent after typing (default false).' },
                },
            },
            async execute(args: Record<string, any>) {
                const res = await callChannelA('POST', '/ui/input', args);
                let finalRes = { ...res };
                if (!res.ok && res.clipboardPrepared) {
                    // Channel A prepared clipboard; fire keyevent PASTE via Channel B
                    const paste = await callChannelB('POST', '/ui/keyevent', { key: 'paste' });
                    finalRes = { ok: Boolean(paste.ok), method: 'clipboard_plus_channelB_paste', paste };
                }
                if (args.submitEnter && finalRes.ok) {
                    const enterRes = await callChannelB('POST', '/ui/keyevent', { key: 'enter' });
                    finalRes.submittedEnter = Boolean(enterRes.ok);
                    if (!enterRes.ok) finalRes.enterError = enterRes.error;
                }
                return jsonText(finalRes, !finalRes.ok);
            },
        },
        {
            name: 'android_ui_swipe',
            tier: 'tier3-ui-control',
            description: 'Swipe/scroll the Android screen by direction (up/down/left/right), exact coordinates, or loop scrolling until scrollUntilText becomes visible.',
            inputSchema: {
                type: 'object',
                properties: {
                    direction: { type: 'string', enum: ['up', 'down', 'left', 'right'], description: 'Swipe direction (up scrolls down a list).' },
                    scrollUntilText: { type: 'string', description: 'If set, repeatedly swipe until this text appears on screen.' },
                    maxSwipes: { type: 'number', description: 'Max swipes when scrollUntilText is set (default 5).' },
                    x1: { type: 'number' },
                    y1: { type: 'number' },
                    x2: { type: 'number' },
                    y2: { type: 'number' },
                    normalized: { type: 'boolean', description: 'Treat x1..y2 as 0..1 normalized coordinates.' },
                    durationMs: { type: 'number', description: 'Swipe duration in ms (default 320).' },
                },
            },
            async execute(args: Record<string, any>) {
                try {
                    const res = await callChannelA('POST', '/ui/swipe', args, 25_000);
                    return jsonText(res, !res.ok);
                }
                catch (err) {
                    if (!args.scrollUntilText) {
                        const fb = await callChannelB('POST', '/ui/swipe', args);
                        return jsonText(fb, !fb.ok);
                    }
                    throw err;
                }
            },
        },
        {
            name: 'android_ui_keyevent',
            tier: 'tier3-ui-control',
            description: 'Send an Android navigation or hardware key event: back, home, recents, enter, del, wake, sleep, power, volume_up, volume_down, notifications, quick_settings, paste, escape, or raw numeric keycode.',
            inputSchema: {
                type: 'object',
                required: ['key'],
                properties: {
                    key: { type: 'string', description: 'Key name (back, home, recents, enter, wake, sleep, etc.) or numeric keycode.' },
                },
            },
            async execute(args: Record<string, any>) {
                const key = String(args.key ?? '').trim().toLowerCase();
                if (['notifications', 'quick_settings', 'power_dialog', 'lock'].includes(key)) {
                    const res = await callChannelA('POST', '/ui/keyevent', { key });
                    return jsonText(res, !res.ok);
                }
                const res = await callChannelB('POST', '/ui/keyevent', { key });
                return jsonText(res, !res.ok);
            },
        },
        {
            name: 'android_ui_wait_for',
            tier: 'tier3-ui-control',
            description: 'Wait until a specific text, resourceId, or foreground packageName appears (or disappears when gone=true), avoiding polling loops.',
            inputSchema: {
                type: 'object',
                properties: {
                    text: { type: 'string', description: 'Text substring to wait for.' },
                    resourceId: { type: 'string', description: 'View resourceId to wait for.' },
                    packageName: { type: 'string', description: 'Foreground packageName to wait for.' },
                    gone: { type: 'boolean', description: 'Wait until the target disappears instead of appears (default false).' },
                    timeoutMs: { type: 'number', description: 'Timeout in ms (default 6000, max 20000).' },
                },
            },
            async execute(args: Record<string, any>) {
                const timeoutMs = typeof args.timeoutMs === 'number' ? args.timeoutMs : 6000;
                const res = await callChannelA('POST', '/ui/wait', args, timeoutMs + 5000);
                return jsonText(res, !res.ok);
            },
        },
        {
            name: 'android_system_settings',
            tier: 'tier3-ui-control',
            description: 'Get or set Android system settings: wifi, bluetooth, brightness (0-255), volume (stream: media/ring/alarm/notification), dnd, screen_timeout (ms), airplane, or raw (namespace+key).',
            inputSchema: {
                type: 'object',
                required: ['action', 'target'],
                properties: {
                    action: { type: 'string', enum: ['get', 'set'], description: 'Read or modify setting.' },
                    target: {
                        type: 'string',
                        enum: ['wifi', 'bluetooth', 'brightness', 'volume', 'dnd', 'screen_timeout', 'airplane', 'raw'],
                        description: 'Setting category.',
                    },
                    value: { description: 'New value when action=set (boolean, number, or string).' },
                    stream: { type: 'string', enum: ['media', 'ring', 'alarm', 'notification'], description: 'Audio stream when target=volume.' },
                    namespace: { type: 'string', enum: ['system', 'secure', 'global'], description: 'Namespace when target=raw.' },
                    key: { type: 'string', description: 'Setting key when target=raw.' },
                },
            },
            async execute(args: Record<string, any>) {
                const data = await callChannelB('POST', '/system/settings', args);
                return jsonText(data, !data.ok);
            },
        },
        {
            name: 'android_media_control',
            tier: 'tier3-ui-control',
            description: 'Inspect or control Android media playback (status, play, pause, play_pause, next, previous, stop).',
            inputSchema: {
                type: 'object',
                required: ['action'],
                properties: {
                    action: {
                        type: 'string',
                        enum: ['status', 'play', 'pause', 'play_pause', 'next', 'previous', 'stop'],
                        description: 'Media control action.',
                    },
                },
            },
            async execute(args: Record<string, any>) {
                const data = await callChannelB('POST', '/media/control', args);
                return jsonText(data, !data.ok);
            },
        },
        {
            name: 'android_notification_action',
            tier: 'tier3-ui-control',
            description: 'Act on an active notification by key (from android_notifications_list): dismiss, open, reply (inline quick-reply), or trigger a numbered action button.',
            inputSchema: {
                type: 'object',
                required: ['key', 'action'],
                properties: {
                    key: { type: 'string', description: 'Notification key from android_notifications_list.' },
                    action: { type: 'string', enum: ['dismiss', 'open', 'reply', 'action'], description: 'Action to execute.' },
                    replyText: { type: 'string', description: 'Message text when action=reply.' },
                    actionIndex: { type: 'number', description: 'Optional action button index.' },
                },
            },
            async execute(args: Record<string, any>) {
                const data = await callChannelA('POST', '/notifications/action', args);
                return jsonText(data, !data.ok);
            },
        },
        {
            name: 'android_screen_power',
            tier: 'tier3-ui-control',
            description: 'Inspect or control phone screen power and lock state: status, wake, sleep, unlock (dismiss keyguard / optional PIN on dev device), stay_on, stay_off.',
            inputSchema: {
                type: 'object',
                required: ['action'],
                properties: {
                    action: {
                        type: 'string',
                        enum: ['status', 'wake', 'sleep', 'unlock', 'stay_on', 'stay_off'],
                        description: 'Screen power action.',
                    },
                    pin: {
                        type: 'string',
                        description: 'Optional numeric/alphanumeric PIN if the device lockscreen requires one when action=unlock.',
                    },
                },
            },
            async execute(args: Record<string, any>) {
                const data = await callChannelB('POST', '/screen/power', args, 15_000);
                return jsonText(data, !data.ok);
            },
        },
        {
            name: 'android_ui_scroll_find',
            tier: 'tier3-ui-control',
            description: 'Automatically scroll a list/page in scrollDirection (down/up/left/right) until a UI node matching text or resourceId appears (stops early if list end is reached), with optional immediate tap.',
            inputSchema: {
                type: 'object',
                properties: {
                    text: { type: 'string', description: 'Visible text or content-desc substring to search for.' },
                    resourceId: { type: 'string', description: 'View resourceId substring to search for.' },
                    scrollDirection: {
                        type: 'string',
                        enum: ['down', 'up', 'left', 'right'],
                        description: 'Semantic scroll direction: down reveals lower items, up reveals upper items (default down).',
                    },
                    maxSwipes: { type: 'number', description: 'Maximum scroll swipes before giving up (default 8, max 20).' },
                    tap: { type: 'boolean', description: 'Immediately tap the matched element when found (default false).' },
                    durationMs: { type: 'number', description: 'Swipe duration in ms (default 360).' },
                    settleMs: { type: 'number', description: 'Wait ms after each swipe for UI to settle (default 420).' },
                },
            },
            async execute(args: Record<string, any>) {
                const maxSwipes = typeof args.maxSwipes === 'number' ? Math.max(1, Math.min(20, args.maxSwipes)) : 8;
                const data = await callChannelA('POST', '/ui/scroll-find', args, maxSwipes * 2500 + 10_000);
                return jsonText(data, !data.ok);
            },
        },
        {
            name: 'android_shell_exec',
            tier: 'tier3-ui-control',
            description: 'Execute a command directly on the Android host OS (outside Kali chroot) via the persistent bridge shell. Useful for dumpsys, pm, am, ip/network diagnostics, and system inspection.',
            inputSchema: {
                type: 'object',
                required: ['command'],
                properties: {
                    command: { type: 'string', description: 'Shell command to execute on the Android host.' },
                    asRoot: { type: 'boolean', description: 'Execute with root privileges (default true on dev device).' },
                    timeoutMs: { type: 'number', description: 'Command timeout in ms (default 10000, max 60000).' },
                    maxOutputChars: { type: 'number', description: 'Max output characters returned (default 12000, max 32000).' },
                },
            },
            async execute(args: Record<string, any>) {
                const timeoutMs = typeof args.timeoutMs === 'number' ? Math.max(1000, Math.min(60_000, args.timeoutMs)) : 10_000;
                const data = await callChannelB('POST', '/shell/exec', args, timeoutMs + 5000);
                return jsonText(data, !data.ok);
            },
        },
    ];
}
