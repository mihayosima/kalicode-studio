import { useEffect, useRef, useState } from 'react';
import {
  ArrowUp,
  AudioLines,
  FileText,
  Image as ImageIcon,
  Keyboard,
  Mic,
  Plus,
  RotateCcw,
  Sparkles,
  Square,
  Terminal as SlashIcon,
  X,
} from 'lucide-react';
import type {
  ClientPreferences,
  MediaAttachment,
  SlashCommandInfo,
  WorkspaceRecord,
} from '@kalicode/shared';
import type { KaliCodeClient } from '../api/client';
import { platformBridge } from '../platform/bridge';

export interface PendingAttachmentItem {
  att: MediaAttachment;
  summary: string;
  previewUrl?: string;
}

interface HoldToTalkComposerProps {
  client: KaliCodeClient;
  workspace: WorkspaceRecord | null;
  prefs: ClientPreferences;
  inputText: string;
  onChangeInput: (val: string) => void;
  pendingAttachments: PendingAttachmentItem[];
  onAddAttachment: (item: PendingAttachmentItem) => void;
  onRemoveAttachment: (idx: number) => void;
  slashSuggestions: SlashCommandInfo[];
  onSelectSlash: (cmd: SlashCommandInfo) => void;
  isRunning: boolean;
  onSend: (overridePrompt?: string) => void;
  onAbort: () => void;
  onToast: (msg: string) => void;
  activeModelId: string;
  demoVoiceState?: {
    phase: 'idle' | 'recording' | 'calibrating';
    cancelZone?: boolean;
    partialText?: string;
  };
}

type VoicePhase = 'idle' | 'recording' | 'calibrating';

interface CalibrationMeta {
  rawText: string;
  calibratedText: string;
  llmUsed: boolean;
  isRestored: boolean;
}

const EQ_WEIGHTS = [0.42, 0.72, 0.94, 0.66, 1.0, 0.76, 0.92, 0.62, 0.4];

function readFileAsDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result ?? ''));
    reader.onerror = () => reject(new Error('读取图片失败'));
    reader.readAsDataURL(file);
  });
}

export function HoldToTalkComposer({
  client,
  workspace,
  prefs,
  inputText,
  onChangeInput,
  pendingAttachments,
  onAddAttachment,
  onRemoveAttachment,
  slashSuggestions,
  onSelectSlash,
  isRunning,
  onSend,
  onAbort,
  onToast,
  activeModelId,
  demoVoiceState,
}: HoldToTalkComposerProps) {
  const [voiceMode, setVoiceMode] = useState(false);
  const [plusMenuOpen, setPlusMenuOpen] = useState(false);
  const [phase, setPhase] = useState<VoicePhase>('idle');
  const [cancelZone, setCancelZone] = useState(false);
  const [level, setLevel] = useState(0);
  const [elapsedMs, setElapsedMs] = useState(0);
  const [partialText, setPartialText] = useState('');
  const [calibrationChip, setCalibrationChip] = useState<CalibrationMeta | null>(null);

  const startYRef = useRef(0);
  const startTimeRef = useRef(0);
  const activePointerIdRef = useRef<number | null>(null);
  const holdingRef = useRef(false);
  const cancelZoneRef = useRef(false);
  const recordingStartedRef = useRef(false);
  const quickMicHoldRef = useRef(false);
  const textareaRef = useRef<HTMLTextAreaElement>(null);

  const effectivePhase = demoVoiceState ? demoVoiceState.phase : phase;
  const effectiveCancel = demoVoiceState ? Boolean(demoVoiceState.cancelZone) : cancelZone;
  const effectivePartial = demoVoiceState?.partialText ?? partialText;

  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, 112)}px`;
  }, [inputText, voiceMode]);

  const hasText = inputText.trim().length > 0 || pendingAttachments.length > 0;

  const handleAttachFile = async (kind: 'image' | 'document', file: File) => {
    setPlusMenuOpen(false);
    try {
      let textContent: string | undefined;
      let base64Data: string | undefined;
      let previewUrl: string | undefined;
      if (kind === 'image') {
        const dataUrl = await readFileAsDataUrl(file);
        base64Data = dataUrl;
        previewUrl = dataUrl;
      } else if (file.size < 200 * 1024) {
        textContent = await file.text().catch(() => undefined);
      }
      const att: MediaAttachment = {
        id: 'att_' + Math.random().toString(36).slice(2, 8),
        kind,
        name: file.name,
        mime: file.type || 'application/octet-stream',
        base64Data,
        textContent,
      };
      let suffix = '';
      try {
        const dec = await client.evaluateModality(activeModelId, { ...att, base64Data: undefined });
        suffix = dec.strategy === 'direct-pass' ? '直传' : '转译';
      } catch {
        suffix = kind === 'image' ? '图片' : '文档';
      }
      onAddAttachment({ att, summary: `${file.name} · ${suffix}`, previewUrl });
      platformBridge.haptic('light');
    } catch (e) {
      onToast(e instanceof Error ? e.message : '附件读取失败');
    }
  };

  const beginHold = async (e: React.PointerEvent<HTMLElement>, fromQuickMic: boolean) => {
    if (phase !== 'idle') return;
    if (!workspace) {
      onToast('请先选择一个项目');
      return;
    }

    e.preventDefault();
    setPlusMenuOpen(false);
    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {
      // ignore
    }

    activePointerIdRef.current = e.pointerId;
    startYRef.current = e.clientY;
    startTimeRef.current = Date.now();
    holdingRef.current = true;
    cancelZoneRef.current = false;
    recordingStartedRef.current = false;
    quickMicHoldRef.current = fromQuickMic;

    setCancelZone(false);
    setLevel(0.12);
    setElapsedMs(0);
    setPartialText('');
    setCalibrationChip(null);
    setPhase('recording');
    platformBridge.haptic('medium');

    try {
      await platformBridge.startVoiceRecording({
        streaming: true,
        onLevel: (lv, ms) => {
          setLevel(lv);
          setElapsedMs(ms);
        },
        onPartial: (text) => setPartialText(text),
      });
      recordingStartedRef.current = true;
      if (!holdingRef.current) {
        await platformBridge.cancelVoiceRecording();
        recordingStartedRef.current = false;
        setPhase('idle');
      }
    } catch (err) {
      holdingRef.current = false;
      recordingStartedRef.current = false;
      setPhase('idle');
      onToast(err instanceof Error ? err.message : '无法启动录音，请检查麦克风权限');
    }
  };

  const moveHold = (e: React.PointerEvent<HTMLElement>) => {
    if (!holdingRef.current || activePointerIdRef.current !== e.pointerId) return;
    const nextCancel = e.clientY - startYRef.current < -62;
    if (nextCancel !== cancelZoneRef.current) {
      cancelZoneRef.current = nextCancel;
      setCancelZone(nextCancel);
      platformBridge.haptic(nextCancel ? 'heavy' : 'light');
    }
  };

  const endHold = async (e: React.PointerEvent<HTMLElement>, cancelledBySystem = false) => {
    if (!holdingRef.current || activePointerIdRef.current !== e.pointerId) return;
    holdingRef.current = false;
    activePointerIdRef.current = null;
    try {
      if (e.currentTarget.hasPointerCapture(e.pointerId)) {
        e.currentTarget.releasePointerCapture(e.pointerId);
      }
    } catch {
      // ignore
    }

    const heldMs = Date.now() - startTimeRef.current;
    const shouldCancel = cancelledBySystem || cancelZoneRef.current;

    if (!recordingStartedRef.current) {
      setPhase('idle');
      setCancelZone(false);
      if (quickMicHoldRef.current && heldMs < 260 && !shouldCancel) {
        setVoiceMode(true);
      }
      return;
    }

    if (shouldCancel) {
      await platformBridge.cancelVoiceRecording();
      recordingStartedRef.current = false;
      setPhase('idle');
      setCancelZone(false);
      setPartialText('');
      onToast('已取消语音');
      return;
    }

    if (heldMs < 320) {
      await platformBridge.cancelVoiceRecording();
      recordingStartedRef.current = false;
      setPhase('idle');
      if (quickMicHoldRef.current) {
        setVoiceMode(true);
        onToast('已切换到按住说话模式');
      } else {
        onToast('按住时间太短');
      }
      return;
    }

    setPhase('calibrating');
    platformBridge.haptic('light');
    try {
      const { audioBase64 } = await platformBridge.stopVoiceRecording();
      recordingStartedRef.current = false;
      const res = await client.transcribeVoice({
        audioBase64,
        workspaceId: workspace?.id,
        clientPrefs: prefs,
        postProcessMode: prefs.voicePostProcessMode,
      });

      const finalText = (res.calibratedText || res.rawText || partialText).trim();
      const raw = (res.rawText || partialText).trim();
      setPhase('idle');
      setPartialText('');

      if (!finalText) {
        onToast('未检测到有效语音');
        return;
      }

      if (prefs.voiceAutoSend && workspace) {
        platformBridge.haptic('medium');
        onSend(finalText);
        return;
      }

      const merged = inputText.trim() ? `${inputText.trim()} ${finalText}` : finalText;
      onChangeInput(merged);
      setVoiceMode(false);
      if (raw && raw !== finalText) {
        setCalibrationChip({
          rawText: raw,
          calibratedText: finalText,
          llmUsed: res.llmUsed,
          isRestored: false,
        });
      }
    } catch (err) {
      recordingStartedRef.current = false;
      setPhase('idle');
      if (partialText.trim()) {
        const merged = inputText.trim() ? `${inputText.trim()} ${partialText.trim()}` : partialText.trim();
        onChangeInput(merged);
        setVoiceMode(false);
        onToast('已填入离线识别文本');
      } else {
        onToast(err instanceof Error ? err.message : '语音识别失败');
      }
      setPartialText('');
    }
  };

  const formatTimer = (ms: number) => {
    const s = Math.max(0, Math.floor(ms / 1000));
    const m = Math.floor(s / 60);
    const rem = s % 60;
    return `${m}:${rem < 10 ? '0' : ''}${rem}`;
  };

  return (
    <footer className="px-3 pt-2 pb-3 shrink-0 bg-[var(--bg)] border-t border-[var(--line)]">
      <div className="max-w-2xl mx-auto space-y-2 relative">
        {/* LIVE STREAMING HOLD-TO-TALK RIBBON */}
        {effectivePhase !== 'idle' && (
          <div
            className={`rounded-2xl px-4 py-3 border anim-enter transition-colors ${
              effectivePhase === 'calibrating'
                ? 'bg-[var(--surface-2)] border-[var(--accent-line)] shimmer-bar'
                : effectiveCancel
                ? 'bg-[var(--surface-2)] border-[var(--danger)]'
                : 'bg-[var(--surface-2)] border-[var(--accent-line)]'
            }`}
          >
            <div className="flex items-center justify-between gap-3 mb-2">
              <div className="flex items-center gap-2">
                {effectivePhase === 'calibrating' ? (
                  <>
                    <Sparkles className="w-3.5 h-3.5 text-[var(--accent)] pulse-dot" />
                    <span className="text-xs font-medium text-[var(--fg)]">语义矫正中 · 去除口癖与重复</span>
                  </>
                ) : (
                  <>
                    <div className="flex items-center gap-[3px] h-3.5">
                      {EQ_WEIGHTS.map((w, idx) => {
                        const lv = demoVoiceState ? 0.62 : level;
                        const h = Math.max(4, Math.min(14, Math.round((0.22 + lv * 0.92) * w * 16)));
                        return (
                          <span
                            key={idx}
                            style={{ height: `${h}px` }}
                            className={`w-[2.5px] rounded-full transition-all duration-75 ${
                              effectiveCancel ? 'bg-[var(--danger)]' : 'bg-[var(--accent)]'
                            }`}
                          />
                        );
                      })}
                    </div>
                    <span
                      className={`text-xs font-medium ${
                        effectiveCancel ? 'text-[var(--danger)]' : 'text-[var(--fg)]'
                      }`}
                    >
                      {effectiveCancel ? '松开手指取消语音' : '实时流式识别中'}
                    </span>
                  </>
                )}
              </div>
              <span className="text-[11px] font-mono text-[var(--fg-muted)]">
                {effectivePhase === 'calibrating' ? '后处理' : formatTimer(demoVoiceState ? 4200 : elapsedMs)}
              </span>
            </div>

            <div className="text-[14px] text-[var(--fg)] leading-relaxed min-h-[22px] break-words">
              {effectivePartial ? (
                <>
                  <span>{effectivePartial}</span>
                  {effectivePhase === 'recording' && <span className="stream-cursor" />}
                </>
              ) : (
                <span className="text-[var(--fg-muted)] text-xs">
                  {effectivePhase === 'calibrating' ? '正在整理语序并纠偏术语...' : '正在倾听，自然表达即可...'}
                </span>
              )}
            </div>

            {effectivePhase === 'recording' && (
              <div className="mt-2 pt-2 border-t border-[var(--line)] flex items-center justify-between text-[11px] text-[var(--fg-muted)]">
                <span>{effectiveCancel ? '松开将丢弃本次录音' : '松手后自动语义矫正'}</span>
                <span className={effectiveCancel ? 'text-[var(--danger)] font-medium' : ''}>↑ 上滑取消</span>
              </div>
            )}
          </div>
        )}

        {/* POST-CALIBRATION COMPACT CHIP */}
        {effectivePhase === 'idle' && calibrationChip && (
          <div className="flex items-center justify-between gap-2 px-3 py-1.5 rounded-xl bg-[var(--surface-1)] border border-[var(--line)] text-xs anim-enter">
            <div className="flex items-center gap-1.5 min-w-0">
              <Sparkles className="w-3.5 h-3.5 text-[var(--accent)] shrink-0" />
              <span className="text-[var(--fg-muted)] truncate">
                {calibrationChip.isRestored ? '已还原语音原文' : '已语义矫正'}
              </span>
            </div>
            <div className="flex items-center gap-1.5 shrink-0">
              <button
                type="button"
                onClick={() => {
                  platformBridge.haptic('light');
                  const next = !calibrationChip.isRestored;
                  const from = next ? calibrationChip.calibratedText : calibrationChip.rawText;
                  const to = next ? calibrationChip.rawText : calibrationChip.calibratedText;
                  onChangeInput(inputText.includes(from) ? inputText.replace(from, to) : to);
                  setCalibrationChip({ ...calibrationChip, isRestored: next });
                }}
                className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-[var(--surface-2)] text-[11px] text-[var(--fg)] cursor-pointer"
              >
                <RotateCcw className="w-3 h-3" />
                <span>{calibrationChip.isRestored ? '恢复矫正' : '还原原文'}</span>
              </button>
              <button
                type="button"
                onClick={() => setCalibrationChip(null)}
                className="p-0.5 text-[var(--fg-faint)] hover:text-[var(--fg)] cursor-pointer"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            </div>
          </div>
        )}

        {/* COMPACT '+' INLINE ACTION BAR (No redundant Voice option!) */}
        {plusMenuOpen && effectivePhase === 'idle' && (
          <div className="grid grid-cols-3 gap-2 p-2 rounded-2xl bg-[var(--surface-2)] border border-[var(--line-strong)] anim-enter">
            <label className="py-2.5 px-2 rounded-xl bg-[var(--surface-1)] border border-[var(--line)] flex flex-col items-center gap-1 cursor-pointer pressable">
              <ImageIcon className="w-4 h-4 text-[var(--fg)]" />
              <span className="text-[11px] text-[var(--fg)]">发送图片</span>
              <input
                type="file"
                accept="image/*"
                className="hidden"
                onChange={(e) => {
                  const f = e.target.files?.[0];
                  if (f) void handleAttachFile('image', f);
                  e.target.value = '';
                }}
              />
            </label>
            <label className="py-2.5 px-2 rounded-xl bg-[var(--surface-1)] border border-[var(--line)] flex flex-col items-center gap-1 cursor-pointer pressable">
              <FileText className="w-4 h-4 text-[var(--fg)]" />
              <span className="text-[11px] text-[var(--fg)]">附加文档</span>
              <input
                type="file"
                accept=".txt,.md,.json,.log,.csv,.ts,.tsx,.js,.py"
                className="hidden"
                onChange={(e) => {
                  const f = e.target.files?.[0];
                  if (f) void handleAttachFile('document', f);
                  e.target.value = '';
                }}
              />
            </label>
            <button
              type="button"
              onClick={() => {
                setPlusMenuOpen(false);
                setVoiceMode(false);
                onChangeInput('/');
                window.setTimeout(() => textareaRef.current?.focus(), 30);
              }}
              className="py-2.5 px-2 rounded-xl bg-[var(--surface-1)] border border-[var(--line)] flex flex-col items-center gap-1 cursor-pointer pressable"
            >
              <SlashIcon className="w-4 h-4 text-[var(--fg)]" />
              <span className="text-[11px] text-[var(--fg)]">斜杠命令</span>
            </button>
          </div>
        )}

        {/* '/' SLASH COMMAND POPOVER */}
        {slashSuggestions.length > 0 && effectivePhase === 'idle' && (
          <div className="rounded-2xl bg-[var(--surface-2)] border border-[var(--line-strong)] overflow-hidden py-1 anim-enter">
            {slashSuggestions.map((cmd) => (
              <button
                key={cmd.name}
                type="button"
                onClick={() => onSelectSlash(cmd)}
                className="w-full px-3.5 py-2.5 hover:bg-[var(--surface-3)] flex items-center justify-between gap-2 text-left cursor-pointer"
              >
                <div className="min-w-0">
                  <span className="text-xs font-mono font-semibold text-[var(--fg)]">{cmd.name}</span>
                  {cmd.argsHint && (
                    <span className="ml-1.5 text-[11px] font-mono text-[var(--fg-muted)]">{cmd.argsHint}</span>
                  )}
                  <div className="text-[11px] text-[var(--fg-muted)] truncate">{cmd.description}</div>
                </div>
              </button>
            ))}
          </div>
        )}

        {/* PENDING ATTACHMENTS (With real image thumbnails) */}
        {pendingAttachments.length > 0 && (
          <div className="flex flex-wrap gap-2">
            {pendingAttachments.map((item, idx) => (
              <div
                key={item.att.id}
                className="inline-flex items-center gap-2 pl-1.5 pr-2.5 py-1 rounded-xl bg-[var(--surface-1)] border border-[var(--line)] text-xs text-[var(--fg)] max-w-full"
              >
                {item.previewUrl ? (
                  <img src={item.previewUrl} alt="" className="w-6 h-6 rounded-lg object-cover shrink-0" />
                ) : (
                  <FileText className="w-3.5 h-3.5 text-[var(--fg-muted)] ml-1 shrink-0" />
                )}
                <span className="truncate max-w-[180px]">{item.summary}</span>
                <button
                  type="button"
                  onClick={() => onRemoveAttachment(idx)}
                  className="text-[var(--fg-faint)] hover:text-[var(--fg)] cursor-pointer"
                >
                  <X className="w-3.5 h-3.5" />
                </button>
              </div>
            ))}
          </div>
        )}

        {/* MAIN COMPOSER CAPSULE */}
        <div
          className={`rounded-[24px] px-2 py-1.5 flex items-end gap-1.5 border transition-colors ${
            effectivePhase === 'recording'
              ? effectiveCancel
                ? 'bg-[var(--danger-soft)] border-[var(--danger)]'
                : 'bg-[var(--accent-soft)] border-[var(--accent-line)]'
              : 'bg-[var(--surface-1)] border-[var(--line)]'
          }`}
        >
          <button
            type="button"
            onClick={() => {
              platformBridge.haptic('light');
              setPlusMenuOpen((v) => !v);
            }}
            aria-label="添加附件或命令"
            className={`w-9 h-9 rounded-full flex items-center justify-center transition shrink-0 cursor-pointer pressable ${
              plusMenuOpen
                ? 'bg-[var(--surface-3)] text-[var(--fg)] rotate-45'
                : 'text-[var(--fg-muted)] hover:text-[var(--fg)]'
            }`}
          >
            <Plus className="w-5 h-5" />
          </button>

          <button
            type="button"
            onClick={() => {
              platformBridge.haptic('light');
              setPlusMenuOpen(false);
              setVoiceMode((v) => !v);
            }}
            aria-label={voiceMode ? '切换键盘' : '切换按住说话条'}
            className={`w-9 h-9 rounded-full flex items-center justify-center transition shrink-0 cursor-pointer pressable ${
              voiceMode
                ? 'bg-[var(--surface-2)] text-[var(--fg)]'
                : 'text-[var(--fg-muted)] hover:text-[var(--fg)]'
            }`}
          >
            {voiceMode ? <Keyboard className="w-4 h-4" /> : <AudioLines className="w-4 h-4" />}
          </button>

          {voiceMode ? (
            <button
              type="button"
              disabled={!workspace || effectivePhase === 'calibrating'}
              onPointerDown={(e) => void beginHold(e, false)}
              onPointerMove={moveHold}
              onPointerUp={(e) => void endHold(e, false)}
              onPointerCancel={(e) => void endHold(e, true)}
              onContextMenu={(e) => e.preventDefault()}
              style={{ touchAction: 'none', userSelect: 'none', WebkitUserSelect: 'none' }}
              className={`flex-1 h-9 rounded-full text-[13px] font-medium flex items-center justify-center gap-1.5 select-none cursor-pointer transition disabled:opacity-40 ${
                effectivePhase === 'recording'
                  ? effectiveCancel
                    ? 'bg-[var(--danger)] text-white'
                    : 'bg-[var(--accent)] text-white'
                  : 'bg-[var(--surface-2)] text-[var(--fg)]'
              }`}
            >
              <span>
                {effectivePhase === 'recording'
                  ? effectiveCancel
                    ? '松开 取消'
                    : '松开 完成识别'
                  : effectivePhase === 'calibrating'
                  ? '语义矫正中...'
                  : '按住 说话'}
              </span>
            </button>
          ) : (
            <textarea
              ref={textareaRef}
              value={inputText}
              onChange={(e) => {
                onChangeInput(e.target.value);
                if (!e.target.value.trim()) setCalibrationChip(null);
              }}
              onFocus={() => setPlusMenuOpen(false)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.shiftKey) {
                  e.preventDefault();
                  onSend();
                }
              }}
              rows={1}
              placeholder="输入需求，或 / 调用命令..."
              className="flex-1 min-w-0 max-h-[112px] py-2 px-1 bg-transparent text-[15px] text-[var(--fg)] placeholder-[var(--fg-faint)] focus:outline-none resize-none leading-snug"
            />
          )}

          {isRunning ? (
            <button
              type="button"
              onClick={onAbort}
              aria-label="停止"
              className="w-9 h-9 rounded-full bg-[var(--danger)] text-white flex items-center justify-center shrink-0 cursor-pointer pressable"
            >
              <Square className="w-3.5 h-3.5 fill-current" />
            </button>
          ) : hasText && !voiceMode ? (
            <button
              type="button"
              disabled={!workspace}
              onClick={() => {
                setCalibrationChip(null);
                onSend();
              }}
              aria-label="发送"
              className="w-9 h-9 rounded-full bg-[var(--cta-bg)] text-[var(--cta-fg)] flex items-center justify-center shrink-0 disabled:opacity-30 cursor-pointer pressable"
            >
              <ArrowUp className="w-4 h-4" strokeWidth={2.5} />
            </button>
          ) : !voiceMode ? (
            <button
              type="button"
              disabled={!workspace || effectivePhase === 'calibrating'}
              onPointerDown={(e) => void beginHold(e, true)}
              onPointerMove={moveHold}
              onPointerUp={(e) => void endHold(e, false)}
              onPointerCancel={(e) => void endHold(e, true)}
              onContextMenu={(e) => e.preventDefault()}
              style={{ touchAction: 'none', userSelect: 'none', WebkitUserSelect: 'none' }}
              aria-label="按住说话"
              className={`w-9 h-9 rounded-full flex items-center justify-center shrink-0 disabled:opacity-30 select-none cursor-pointer transition ${
                effectivePhase === 'recording'
                  ? effectiveCancel
                    ? 'bg-[var(--danger)] text-white scale-105'
                    : 'bg-[var(--accent)] text-white scale-105'
                  : 'bg-[var(--cta-bg)] text-[var(--cta-fg)]'
              }`}
            >
              <Mic className="w-4 h-4" strokeWidth={2.2} />
            </button>
          ) : null}
        </div>
      </div>
    </footer>
  );
}
