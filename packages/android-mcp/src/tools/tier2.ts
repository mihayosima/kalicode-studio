import path from 'node:path';
import { callChannelA, callChannelB } from '../bridgeClient.js';
import type { AndroidCapabilityTool } from '../types.js';
import { jsonText } from '../types.js';
export function createTier2Tools(): AndroidCapabilityTool[] {
    return [
        {
            name: 'android_clipboard_write',
            tier: 'tier2-app-link',
            description: 'Write text into the Android system clipboard.',
            inputSchema: {
                type: 'object',
                required: ['text'],
                properties: {
                    text: { type: 'string', description: 'Text content to copy to clipboard.' },
                    label: { type: 'string', description: 'Optional clip label.' },
                },
            },
            async execute(args: Record<string, any>) {
                try {
                    const data = await callChannelA('POST', '/clipboard', args);
                    return jsonText(data);
                }
                catch {
                    const fb = await callChannelB('POST', '/clipboard', args);
                    return jsonText(fb);
                }
            },
        },
        {
            name: 'android_notify_send',
            tier: 'tier2-app-link',
            description: 'Send a local Android system notification (great for task completion alerts or deep-link handoff).',
            inputSchema: {
                type: 'object',
                required: ['title', 'text'],
                properties: {
                    title: { type: 'string', description: 'Notification title.' },
                    text: { type: 'string', description: 'Notification body text.' },
                    uri: { type: 'string', description: 'Optional URL or deep link to open when tapped.' },
                },
            },
            async execute(args: Record<string, any>) {
                const data = await callChannelA('POST', '/notify/send', args);
                return jsonText(data);
            },
        },
        {
            name: 'android_toast_or_tts',
            tier: 'tier2-app-link',
            description: 'Show a brief Android Toast message and/or speak text aloud via Android Text-To-Speech (Chinese & English supported).',
            inputSchema: {
                type: 'object',
                properties: {
                    toast: { type: 'string', description: 'Optional Toast message to display on screen.' },
                    speak: { type: 'string', description: 'Optional text to speak via TTS.' },
                    speechRate: { type: 'number', description: 'TTS speech rate 0.5-2.0 (default 1.05).' },
                    interrupt: { type: 'boolean', description: 'Interrupt current speech queue (default true).' },
                },
            },
            async execute(args: Record<string, any>) {
                const data = await callChannelA('POST', '/feedback/toast-tts', args);
                return jsonText(data);
            },
        },
        {
            name: 'android_app_launch',
            tier: 'tier2-app-link',
            description: 'Launch an Android app by packageName, explicit activity, URL/deep-link URI, or Intent action.',
            inputSchema: {
                type: 'object',
                properties: {
                    packageName: { type: 'string', description: 'App package name (e.g. com.tencent.mm, com.android.chrome).' },
                    activity: { type: 'string', description: 'Optional explicit Activity class name.' },
                    uri: { type: 'string', description: 'Optional URL or deep-link URI (e.g. https://..., weixin://...).' },
                    action: { type: 'string', description: 'Optional Android Intent action (defaults to VIEW when uri is set).' },
                },
            },
            async execute(args: Record<string, any>) {
                try {
                    const data = await callChannelB('POST', '/apps/launch', args);
                    return jsonText(data);
                }
                catch {
                    const data = await callChannelA('POST', '/app/launch', args);
                    return jsonText(data);
                }
            },
        },
        {
            name: 'android_share_content',
            tier: 'tier2-app-link',
            description: 'Invoke Android system Share sheet (or share directly to a targetPackage) with text and/or a file from either Android /sdcard or Kali workspace.',
            inputSchema: {
                type: 'object',
                properties: {
                    text: { type: 'string', description: 'Text content to share.' },
                    subject: { type: 'string', description: 'Optional share subject.' },
                    filePath: { type: 'string', description: 'Path to file on Android /sdcard to share.' },
                    sourceKaliPath: {
                        type: 'string',
                        description: 'Optional file path inside Kali chroot; automatically staged to /sdcard/Download/KaliCode/ before sharing.',
                    },
                    mimeType: { type: 'string', description: 'Optional MIME type (auto-detected from extension if omitted).' },
                    targetPackage: { type: 'string', description: 'Optional target app package name to skip chooser.' },
                },
            },
            async execute(args: Record<string, any>) {
                let shareFilePath = typeof args.filePath === 'string' ? args.filePath : '';
                if (!shareFilePath && typeof args.sourceKaliPath === 'string' && args.sourceKaliPath.trim()) {
                    const baseName = path.basename(args.sourceKaliPath.trim());
                    const staged = await callChannelB('POST', '/storage/write', {
                        sourceKaliPath: args.sourceKaliPath.trim(),
                        destPath: `share/${baseName}`,
                        scanMedia: true,
                    });
                    shareFilePath = staged.path;
                }
                const data = await callChannelA('POST', '/share', {
                    text: args.text,
                    subject: args.subject,
                    filePath: shareFilePath,
                    mimeType: args.mimeType,
                    targetPackage: args.targetPackage,
                });
                return jsonText({ ...data, ...(shareFilePath ? { sharedFilePath: shareFilePath } : {}) });
            },
        },
        {
            name: 'android_storage_write',
            tier: 'tier2-app-link',
            description: 'Export a file from Kali workspace, raw text, or base64 data into Android shared storage (defaults to /sdcard/Download/KaliCode/<destPath>) and trigger MediaStore scan.',
            inputSchema: {
                type: 'object',
                required: ['destPath'],
                properties: {
                    destPath: { type: 'string', description: 'Relative path under /sdcard/Download/KaliCode/ or absolute /sdcard/... path.' },
                    sourceKaliPath: { type: 'string', description: 'Source file path inside Kali chroot to copy.' },
                    text: { type: 'string', description: 'UTF-8 text content to write.' },
                    base64: { type: 'string', description: 'Base64-encoded binary content to write.' },
                    scanMedia: { type: 'boolean', description: 'Notify Android MediaStore (default true).' },
                },
            },
            async execute(args: Record<string, any>) {
                const data = await callChannelB('POST', '/storage/write', args, 30_000);
                return jsonText(data);
            },
        },
        {
            name: 'android_calendar_create',
            tier: 'tier2-app-link',
            description: 'Create an Android calendar event.',
            inputSchema: {
                type: 'object',
                required: ['title', 'startMs'],
                properties: {
                    title: { type: 'string', description: 'Event title.' },
                    startMs: { type: 'number', description: 'Start time in epoch milliseconds.' },
                    endMs: { type: 'number', description: 'End time in epoch milliseconds (defaults to startMs + 1 hour).' },
                    location: { type: 'string', description: 'Optional event location.' },
                    description: { type: 'string', description: 'Optional event notes.' },
                    allDay: { type: 'boolean', description: 'Whether event is all-day (default false).' },
                },
            },
            async execute(args: Record<string, any>) {
                const data = await callChannelA('POST', '/calendar/create', args);
                return jsonText(data);
            },
        },
        {
            name: 'android_alarm_timer_set',
            tier: 'tier2-app-link',
            description: 'Set an Android alarm (hour/minute) or countdown timer (seconds).',
            inputSchema: {
                type: 'object',
                required: ['kind'],
                properties: {
                    kind: { type: 'string', enum: ['alarm', 'timer'], description: 'Alarm or countdown timer.' },
                    hour: { type: 'number', description: '24-hour value (0-23) when kind=alarm.' },
                    minute: { type: 'number', description: 'Minute value (0-59) when kind=alarm.' },
                    seconds: { type: 'number', description: 'Duration in seconds when kind=timer.' },
                    message: { type: 'string', description: 'Optional label for the alarm/timer.' },
                    skipUi: { type: 'boolean', description: 'Skip Clock confirmation UI (default true).' },
                },
            },
            async execute(args: Record<string, any>) {
                const data = await callChannelA('POST', '/alarm/set', args);
                return jsonText(data);
            },
        },
        {
            name: 'android_draft_message',
            tier: 'tier2-app-link',
            description: 'Open an SMS or Email compose screen pre-filled with recipient, subject, and body.',
            inputSchema: {
                type: 'object',
                required: ['channel', 'to'],
                properties: {
                    channel: { type: 'string', enum: ['sms', 'email'], description: 'Message channel.' },
                    to: { type: 'string', description: 'Phone number or email address.' },
                    subject: { type: 'string', description: 'Subject (email only).' },
                    body: { type: 'string', description: 'Pre-filled message body.' },
                },
            },
            async execute(args: Record<string, any>) {
                const data = await callChannelA('POST', '/message/draft', args);
                return jsonText(data);
            },
        },
        {
            name: 'android_apk_install',
            tier: 'tier2-app-link',
            description: 'Silently install an APK from Kali workspace or Android storage using root pm install -r -g, with optional automatic app launch.',
            inputSchema: {
                type: 'object',
                required: ['path'],
                properties: {
                    path: { type: 'string', description: 'Path to .apk file (inside Kali chroot or Android storage).' },
                    grantPermissions: { type: 'boolean', description: 'Auto-grant runtime permissions via -g (default true).' },
                    launchAfterInstall: { type: 'boolean', description: 'Launch the app immediately after installation (default false).' },
                    packageName: { type: 'string', description: 'App packageName (required if launchAfterInstall=true).' },
                },
            },
            async execute(args: Record<string, any>) {
                const data = await callChannelB('POST', '/apk/install', args, 90_000);
                return jsonText(data, !data.ok);
            },
        },
        {
            name: 'android_app_manage',
            tier: 'tier2-app-link',
            description: 'Manage an installed Android app: inspect package info, force-stop, clear data, or grant/revoke runtime permissions.',
            inputSchema: {
                type: 'object',
                required: ['packageName', 'action'],
                properties: {
                    packageName: { type: 'string', description: 'Target package name.' },
                    action: {
                        type: 'string',
                        enum: ['info', 'force-stop', 'clear-data', 'grant-permission', 'revoke-permission'],
                        description: 'Management action to perform.',
                    },
                    permission: { type: 'string', description: 'Android permission name when action is grant/revoke-permission.' },
                },
            },
            async execute(args: Record<string, any>) {
                const data = await callChannelB('POST', '/apps/manage', args);
                return jsonText(data, !data.ok);
            },
        },
        {
            name: 'android_intent_send',
            tier: 'tier2-app-link',
            description: 'Send a custom Android Intent (start activity, broadcast, or service) with action, URI/deep-link, component, packageName, MIME type, flags, and typed extras.',
            inputSchema: {
                type: 'object',
                properties: {
                    mode: {
                        type: 'string',
                        enum: ['activity', 'broadcast', 'service'],
                        description: 'Intent dispatch mode (default activity).',
                    },
                    action: { type: 'string', description: 'Android Intent action (e.g. android.intent.action.VIEW, android.settings.WIFI_SETTINGS).' },
                    uri: { type: 'string', description: 'Data URI / DeepLink (e.g. amapuri://..., weixin://..., https://...).' },
                    mimeType: { type: 'string', description: 'Optional MIME type (-t).' },
                    packageName: { type: 'string', description: 'Optional target package name (-p).' },
                    component: { type: 'string', description: 'Optional explicit component (-n, e.g. com.android.settings/.Settings).' },
                    category: { type: 'string', description: 'Optional Intent category (-c).' },
                    flags: { type: 'number', description: 'Optional integer Intent flags (-f).' },
                    extras: {
                        type: 'object',
                        description: 'Optional key-value extras map (string/number/boolean values).',
                    },
                },
            },
            async execute(args: Record<string, any>) {
                const data = await callChannelB('POST', '/intent/send', args, 15_000);
                return jsonText(data, !data.ok);
            },
        },
        {
            name: 'android_return_to_session',
            tier: 'tier2-app-link',
            description: 'Bring KaliCode Studio back to the foreground and open the active conversation session after operating other Android apps.',
            inputSchema: {
                type: 'object',
                properties: {
                    sessionId: { type: 'string', description: 'Optional target sessionId (defaults to current session).' },
                    workspaceId: { type: 'string', description: 'Optional target workspaceId (defaults to current workspace).' },
                    force: { type: 'boolean', description: 'Force foreground switch even if already detected in foreground (default false).' },
                },
            },
            async execute(args: Record<string, any> = {}) {
                const sessionId = typeof args.sessionId === 'string' && args.sessionId.trim()
                    ? args.sessionId.trim()
                    : (process.env.KALICODE_SESSION_ID || '');
                const workspaceId = typeof args.workspaceId === 'string' && args.workspaceId.trim()
                    ? args.workspaceId.trim()
                    : (process.env.KALICODE_WORKSPACE_ID || '');
                const data = await callChannelA('POST', '/app/return-session', {
                    sessionId,
                    workspaceId,
                    force: Boolean(args.force),
                });
                return jsonText(data, !data.ok);
            },
        },
    ];
}
