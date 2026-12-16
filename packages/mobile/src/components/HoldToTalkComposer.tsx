import { useEffect, useRef, useState } from 'react';
import {
  ArrowUp,
  FileText,
  Image as ImageIcon,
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
import {
  canToggleVoiceRevision,
  createVoiceRevision,
  joinSpacedSegments,
  shouldApplyVoiceUpdate,
  toggleVoiceRevision,
  type VoiceSegmentRevision,
} from './voiceDraft';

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
    hasUndo?: boolean;
  };
}

type VoicePhase = 'idle' | 'recording' | 'transcribing';

interface InFlightPolish {
  baseDraft: string;
  rawDraft: string;
  expectedDraft: string;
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
  const [plusMenuOpen, setPlusMenuOpen] = useState(false);
  const [phase, setPhase] = useState<VoicePhase>('idle');
  const [isRefining, setIsRefining] = useState(false);
  const [cancelZone, setCancelZone] = useState(false);
  const [level, setLevel] = useState(0);
  const [elapsedMs, setElapsedMs] = useState(0);
  const [revision, setRevision] = useState<VoiceSegmentRevision | null>(null);

  const partialTextRef = useRef('');
  const voiceBaseRef = useRef('');
  const latestDraftRef = useRef(inputText);
  const inFlightPolishRef = useRef<InFlightPolish | null>(null);
  const startYRef = useRef(0);
  const startTimeRef = useRef(0);
  const activePointerIdRef = useRef<number | null>(null);
  const holdingRef = useRef(false);
  const cancelZoneRef = useRef(false);
  const recordingStartedRef = useRef(false);
  const voiceOpRevRef = useRef(0);
  const calibrationAbortRef = useRef<AbortController | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);

  // Keep latestDraftRef synchronized with external prop changes (e.g. session switch, clear)
  useEffect(() => {
    latestDraftRef.current = inputText;
    if (!inputText.trim()) {
      setRevision(null);
    }
  }, [inputText]);

  const applyDraft = (nextText: string) => {
    latestDraftRef.current = nextText;
    onChangeInput(nextText);
  };

  const effectiveRecording = demoVoiceState ? demoVoiceState.phase === 'recording' : phase === 'recording';
  const effectiveRefining = demoVoiceState
    ? demoVoiceState.phase === 'calibrating'
    : phase === 'transcribing' || isRefining;
  const effectiveCancel = demoVoiceState ? Boolean(demoVoiceState.cancelZone) : cancelZone;

  const cancelPendingRefinement = (restoreRaw = false) => {
    voiceOpRevRef.current += 1;
    if (calibrationAbortRef.current) {
      calibrationAbortRef.current.abort();
      calibrationAbortRef.current = null;
    }
    const inFlight = inFlightPolishRef.current;
    inFlightPolishRef.current = null;
    setIsRefining(false);
    if (restoreRaw && inFlight && shouldApplyVoiceUpdate(latestDraftRef.current, inFlight.expectedDraft, inFlight.baseDraft)) {
      applyDraft(inFlight.rawDraft);
    }
  };

  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, 136)}px`;
  }, [inputText]);

  useEffect(() => {
    return () => {
      cancelPendingRefinement(false);
      if (recordingStartedRef.current) {
        recordingStartedRef.current = false;
        holdingRef.current = false;
        void platformBridge.cancelVoiceRecording();
      }
    };
  }, [workspace?.id]);

  const hasPayload = inputText.trim().length > 0 || pendingAttachments.length > 0;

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

  const beginHold = async (e: React.PointerEvent<HTMLButtonElement>) => {
    if (phase !== 'idle') return;
    if (!workspace) return;

    e.preventDefault();
    setPlusMenuOpen(false);
    // If previous segment is still mid-stream polishing, settle it cleanly to its raw ASR draft
    // before capturing baseDraft so we never append after half-streamed text.
    cancelPendingRefinement(true);
    textareaRef.current?.blur();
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

    const capturedBase = latestDraftRef.current;
    voiceBaseRef.current = capturedBase;
    partialTextRef.current = '';
    setCancelZone(false);
    setLevel(0.14);
    setElapsedMs(0);
    setRevision(null);
    setPhase('recording');
    platformBridge.haptic('medium');

    const useLocalStreaming = prefs.asrProvider === 'local-sensevoice';
    try {
      await platformBridge.startVoiceRecording({
        streaming: useLocalStreaming,
        onLevel: (lv, ms) => {
          setLevel(lv);
          setElapsedMs(ms);
        },
        onPartial: useLocalStreaming
          ? (text) => {
              if (!holdingRef.current) return;
              partialTextRef.current = text;
              if (text.trim()) {
                applyDraft(joinSpacedSegments(voiceBaseRef.current, text));
              }
            }
          : undefined,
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
      onToast(err instanceof Error ? err.message : '无法启动录音');
    }
  };

  const moveHold = (e: React.PointerEvent<HTMLButtonElement>) => {
    if (!holdingRef.current || activePointerIdRef.current !== e.pointerId) return;
    const nextCancel = e.clientY - startYRef.current < -58;
    if (nextCancel !== cancelZoneRef.current) {
      cancelZoneRef.current = nextCancel;
      setCancelZone(nextCancel);
      platformBridge.haptic(nextCancel ? 'heavy' : 'light');
    }
  };

  const endHold = async (e: React.PointerEvent<HTMLButtonElement>, cancelledBySystem = false) => {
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
    const baseDraft = voiceBaseRef.current;
    const latestPartial = partialTextRef.current.trim();

    if (!recordingStartedRef.current) {
      setPhase('idle');
      setCancelZone(false);
      return;
    }

    if (shouldCancel || heldMs < 280) {
      await platformBridge.cancelVoiceRecording().catch(() => {});
      recordingStartedRef.current = false;
      setPhase('idle');
      setCancelZone(false);
      partialTextRef.current = '';
      applyDraft(baseDraft);
      if (heldMs < 280 && !shouldCancel) onToast('按住说话');
      return;
    }

    // Keep live partial visible in textarea immediately (zero blank gap)
    const opRev = ++voiceOpRevRef.current;
    setPhase('transcribing');
    setCancelZone(false);
    platformBridge.haptic('light');

    let rawSegment = '';
    let stage1Segment = '';
    let transcribeFailedMsg = '';
    try {
      const { audioBase64 } = await platformBridge.stopVoiceRecording();
      recordingStartedRef.current = false;
      const res = await client.transcribeVoice({
        audioBase64,
        asrProvider: prefs.asrProvider,
        workspaceId: workspace?.id,
        clientPrefs: prefs,
        postProcessMode: prefs.voicePostProcessMode,
        skipLlm: true,
      });
      if (voiceOpRevRef.current !== opRev) {
        setPhase('idle');
        return;
      }
      rawSegment = (res.rawText || '').trim();
      stage1Segment = (res.calibratedText || rawSegment).trim();
    } catch (err) {
      recordingStartedRef.current = false;
      if (voiceOpRevRef.current !== opRev) {
        setPhase('idle');
        return;
      }
      transcribeFailedMsg = err instanceof Error ? err.message : '语音识别失败';
    }

    setPhase('idle');
    partialTextRef.current = '';

    // Never pass incomplete partial ASR to LLM if full ASR failed
    if (transcribeFailedMsg) {
      applyDraft(latestPartial ? joinSpacedSegments(baseDraft, latestPartial) : baseDraft);
      onToast(transcribeFailedMsg);
      return;
    }

    if (!stage1Segment) {
      applyDraft(baseDraft);
      return;
    }

    // Commit fast offline ASR text immediately in textarea
    const rawDraft = joinSpacedSegments(baseDraft, rawSegment || stage1Segment);
    const stage1Draft = joinSpacedSegments(baseDraft, stage1Segment);
    applyDraft(stage1Draft);

    const shouldStreamLlm = prefs.voicePostProcessMode !== 'raw';
    if (!shouldStreamLlm) {
      const rev = createVoiceRevision({
        id: opRev,
        baseDraft,
        rawSegment,
        polishedSegment: stage1Segment,
      });
      setRevision(rev);
      if (prefs.voiceAutoSend && workspace && !baseDraft.trim()) {
        platformBridge.haptic('medium');
        onSend(stage1Segment);
      }
      return;
    }

    // Async streaming LLM post-processing (Mic & Send stay unlocked; edits/sends cancel safely)
    const ac = new AbortController();
    calibrationAbortRef.current = ac;
    inFlightPolishRef.current = {
      baseDraft,
      rawDraft,
      expectedDraft: stage1Draft,
    };
    setIsRefining(true);

    try {
      const streamRes = await client.calibrateInputStream(
        {
          rawText: stage1Segment,
          workspaceId: workspace?.id,
          clientPrefs: prefs,
          postProcessMode: prefs.voicePostProcessMode,
          useLlm: true,
        },
        (_delta, accumulated) => {
          if (voiceOpRevRef.current !== opRev) return;
          const inFlight = inFlightPolishRef.current;
          if (!inFlight) return;
          if (!shouldApplyVoiceUpdate(latestDraftRef.current, inFlight.expectedDraft, baseDraft)) {
            cancelPendingRefinement(false);
            return;
          }
          const trimmed = accumulated.trim();
          if (trimmed) {
            const nextDraft = joinSpacedSegments(baseDraft, trimmed);
            inFlight.expectedDraft = nextDraft;
            applyDraft(nextDraft);
          }
        },
        ac.signal
      );

      if (voiceOpRevRef.current !== opRev) return;
      const inFlight = inFlightPolishRef.current;
      if (calibrationAbortRef.current === ac) calibrationAbortRef.current = null;
      inFlightPolishRef.current = null;
      setIsRefining(false);

      if (inFlight && !shouldApplyVoiceUpdate(latestDraftRef.current, inFlight.expectedDraft, baseDraft)) {
        return;
      }

      const finalSegment = (streamRes.calibratedText || stage1Segment).trim();
      if (!finalSegment) return;

      const finalDraft = joinSpacedSegments(baseDraft, finalSegment);
      applyDraft(finalDraft);

      const rev = createVoiceRevision({
        id: opRev,
        baseDraft,
        rawSegment: rawSegment || stage1Segment,
        polishedSegment: finalSegment,
      });
      setRevision(rev);

      if (prefs.voiceAutoSend && workspace && !baseDraft.trim()) {
        platformBridge.haptic('medium');
        onSend(finalSegment);
      }
    } catch {
      if (calibrationAbortRef.current === ac) calibrationAbortRef.current = null;
      if (voiceOpRevRef.current === opRev) {
        const inFlight = inFlightPolishRef.current;
        inFlightPolishRef.current = null;
        setIsRefining(false);
        if (inFlight && shouldApplyVoiceUpdate(latestDraftRef.current, inFlight.expectedDraft, baseDraft)) {
          applyDraft(inFlight.rawDraft);
        }
      }
    }
  };

  const handleToggleRevision = () => {
    if (!revision) return;
    const toggled = toggleVoiceRevision(latestDraftRef.current, revision);
    if (!toggled) {
      setRevision(null);
      return;
    }
    platformBridge.haptic('light');
    applyDraft(toggled.nextDraft);
    setRevision(toggled.nextRevision);
  };

  const handleSendClick = () => {
    cancelPendingRefinement(false);
    setRevision(null);
    onSend();
  };

  const formatTimer = (ms: number) => {
    const s = Math.max(0, Math.floor(ms / 1000));
    const m = Math.floor(s / 60);
    const rem = s % 60;
    return `${m}:${rem < 10 ? '0' : ''}${rem}`;
  };

  const showUndoBtn =
    !effectiveRecording &&
    !effectiveRefining &&
    Boolean(demoVoiceState?.hasUndo || canToggleVoiceRevision(inputText, revision));

  return (
    <footer className="px-3 pt-2 pb-3.5 shrink-0 bg-[var(--bg)] border-t border-[var(--line)]">
      <div className="max-w-2xl mx-auto space-y-2 relative">
        {/* COMPACT LIVE RECORDING STRIP (partial text streams directly into textarea below) */}
        {effectiveRecording && (
          <div
            className={`rounded-2xl px-4 py-2.5 border anim-enter transition-colors bg-[var(--surface-2)] flex items-center justify-between gap-3 ${
              effectiveCancel ? 'border-[var(--danger)]' : 'border-[var(--accent-line)]'
            }`}
          >
            <div className="flex items-center gap-[3px] h-4">
              {EQ_WEIGHTS.map((w, idx) => {
                const lv = demoVoiceState ? 0.62 : level;
                const h = Math.max(4, Math.min(16, Math.round((0.22 + lv * 0.92) * w * 18)));
                return (
                  <span
                    key={idx}
                    style={{ height: `${h}px` }}
                    className={`w-[3px] rounded-full transition-all duration-75 ${
                      effectiveCancel ? 'bg-[var(--danger)]' : 'bg-[var(--accent)]'
                    }`}
                  />
                );
              })}
            </div>
            <div className="flex items-center gap-3 text-[11px]">
              <span className={effectiveCancel ? 'text-[var(--danger)] font-medium' : 'text-[var(--fg-muted)]'}>
                {effectiveCancel ? '松开取消' : '↑ 取消'}
              </span>
              <span className="font-mono text-[var(--fg-muted)]">
                {formatTimer(demoVoiceState ? 4200 : elapsedMs)}
              </span>
            </div>
          </div>
        )}

        {/* COMPACT '+' INLINE ACTION BAR */}
        {plusMenuOpen && !effectiveRecording && (
          <div className="grid grid-cols-3 gap-2 p-2 rounded-2xl bg-[var(--surface-2)] border border-[var(--line-strong)] anim-enter">
            <label className="py-3 px-2 rounded-xl bg-[var(--surface-1)] border border-[var(--line)] flex flex-col items-center gap-1.5 cursor-pointer pressable">
              <ImageIcon className="w-5 h-5 text-[var(--fg)]" />
              <span className="text-xs text-[var(--fg)]">图片</span>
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
            <label className="py-3 px-2 rounded-xl bg-[var(--surface-1)] border border-[var(--line)] flex flex-col items-center gap-1.5 cursor-pointer pressable">
              <FileText className="w-5 h-5 text-[var(--fg)]" />
              <span className="text-xs text-[var(--fg)]">文档</span>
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
                applyDraft('/');
                window.setTimeout(() => textareaRef.current?.focus(), 30);
              }}
              className="py-3 px-2 rounded-xl bg-[var(--surface-1)] border border-[var(--line)] flex flex-col items-center gap-1.5 cursor-pointer pressable"
            >
              <SlashIcon className="w-5 h-5 text-[var(--fg)]" />
              <span className="text-xs text-[var(--fg)]">命令</span>
            </button>
          </div>
        )}

        {/* '/' SLASH COMMAND POPOVER */}
        {slashSuggestions.length > 0 && !effectiveRecording && (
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

        {/* PENDING ATTACHMENTS */}
        {pendingAttachments.length > 0 && (
          <div className="flex flex-wrap gap-2">
            {pendingAttachments.map((item, idx) => (
              <div
                key={item.att.id}
                className="inline-flex items-center gap-2 pl-1.5 pr-2.5 py-1 rounded-xl bg-[var(--surface-1)] border border-[var(--line)] text-xs text-[var(--fg)] max-w-full"
              >
                {item.previewUrl ? (
                  <img src={item.previewUrl} alt="" className="w-9 h-9 rounded-lg object-cover shrink-0" />
                ) : (
                  <FileText className="w-4 h-4 text-[var(--fg-muted)] ml-1 shrink-0" />
                )}
                <span className="truncate max-w-[170px]">{item.summary}</span>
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

        {/* MAIN COMPOSER CAPSULE (44px touch targets, inline undo/refining indicator, separated Mic + Send) */}
        <div
          className={`rounded-[26px] px-2 py-2 flex items-end gap-1.5 border transition-all ${
            effectiveRecording
              ? effectiveCancel
                ? 'bg-[var(--danger-soft)] border-[var(--danger)]'
                : 'bg-[var(--accent-soft)] border-[var(--accent-line)]'
              : effectiveRefining
              ? 'bg-[var(--surface-1)] border-[var(--accent-line)] shimmer-bar'
              : 'bg-[var(--surface-1)] border-[var(--line)]'
          }`}
        >
          <button
            type="button"
            onClick={() => {
              platformBridge.haptic('light');
              setPlusMenuOpen((v) => !v);
            }}
            aria-label="附件或命令"
            className={`w-11 h-11 rounded-full flex items-center justify-center transition shrink-0 cursor-pointer pressable ${
              plusMenuOpen
                ? 'bg-[var(--surface-3)] text-[var(--fg)] rotate-45'
                : 'text-[var(--fg-muted)] hover:text-[var(--fg)]'
            }`}
          >
            <Plus className="w-5 h-5" />
          </button>

          <textarea
            ref={textareaRef}
            value={inputText}
            onChange={(e) => {
              cancelPendingRefinement(false);
              applyDraft(e.target.value);
            }}
            onFocus={() => setPlusMenuOpen(false)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey) {
                e.preventDefault();
                if (hasPayload && !isRunning) {
                  handleSendClick();
                }
              }
            }}
            rows={1}
            placeholder="输入消息..."
            className="flex-1 min-w-0 min-h-[44px] max-h-[136px] py-2.5 px-1 bg-transparent text-[16px] text-[var(--fg)] placeholder-[var(--fg-faint)] focus:outline-none resize-none leading-[1.4]"
          />

          {/* CLEAN INLINE STATUS / UNDO SLOT INSIDE CAPSULE */}
          {effectiveRefining && (
            <button
              type="button"
              onClick={() => {
                platformBridge.haptic('light');
                cancelPendingRefinement(true);
              }}
              aria-label="撤销整理"
              title="撤销整理并还原原文"
              className="w-8 h-8 mb-1.5 rounded-full bg-[var(--accent-soft)] text-[var(--accent)] flex items-center justify-center shrink-0 cursor-pointer pulse-dot"
            >
              <Sparkles className="w-4 h-4" />
            </button>
          )}

          {showUndoBtn && (
            <button
              type="button"
              onClick={handleToggleRevision}
              aria-label={revision?.state === 'raw' ? '恢复整理' : '还原原文'}
              title={revision?.state === 'raw' ? '恢复整理' : '还原原文'}
              className={`w-8 h-8 mb-1.5 rounded-full flex items-center justify-center shrink-0 cursor-pointer pressable anim-enter ${
                revision?.state === 'raw'
                  ? 'bg-[var(--accent-soft)] text-[var(--accent)]'
                  : 'text-[var(--fg-muted)] hover:text-[var(--fg)] hover:bg-[var(--surface-2)]'
              }`}
            >
              <RotateCcw className="w-4 h-4" />
            </button>
          )}

          {/* DEDICATED 44px HOLD-TO-TALK MIC BUTTON — always unlocked even during async refining */}
          <button
            type="button"
            disabled={!workspace || phase === 'transcribing'}
            onPointerDown={(e) => void beginHold(e)}
            onPointerMove={moveHold}
            onPointerUp={(e) => void endHold(e, false)}
            onPointerCancel={(e) => void endHold(e, true)}
            onContextMenu={(e) => e.preventDefault()}
            style={{ touchAction: 'none', userSelect: 'none', WebkitUserSelect: 'none' }}
            aria-label="按住说话"
            className={`w-11 h-11 rounded-full flex items-center justify-center shrink-0 disabled:opacity-40 select-none cursor-pointer transition ${
              effectiveRecording
                ? effectiveCancel
                  ? 'bg-[var(--danger)] text-white scale-110'
                  : 'bg-[var(--accent)] text-white scale-110'
                : 'bg-[var(--surface-2)] text-[var(--fg)] hover:bg-[var(--surface-3)]'
            }`}
          >
            <Mic className="w-5 h-5" strokeWidth={2.1} />
          </button>

          {/* DEDICATED 44px SEND / STOP BUTTON — always unlocked when text exists */}
          {isRunning ? (
            <button
              type="button"
              onClick={onAbort}
              aria-label="停止"
              className="w-11 h-11 rounded-full bg-[var(--danger)] text-white flex items-center justify-center shrink-0 cursor-pointer pressable"
            >
              <Square className="w-4 h-4 fill-current" />
            </button>
          ) : (
            <button
              type="button"
              disabled={!workspace || !hasPayload || effectiveRecording || phase === 'transcribing'}
              onClick={handleSendClick}
              aria-label="发送"
              className="w-11 h-11 rounded-full bg-[var(--cta-bg)] text-[var(--cta-fg)] flex items-center justify-center shrink-0 disabled:opacity-30 cursor-pointer pressable"
            >
              <ArrowUp className="w-5 h-5" strokeWidth={2.5} />
            </button>
          )}
        </div>
      </div>
    </footer>
  );
}
