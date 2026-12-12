import type {
  ClientPreferences,
  MediaAttachment,
  ModalityKind,
  ModalityRouteDecision,
  ModelProfile,
  VoicePostProcessMode,
} from '@kalicode/shared';
import type { ConfigStore } from '../config/store.js';

export interface ModalityTranscoder {
  readonly id: string;
  readonly sourceKind: Exclude<ModalityKind, 'text'>;
  readonly ready: boolean;
  transcode(attachment: MediaAttachment): Promise<string>;
}

export class ModalityNegotiator {
  private transcoders = new Map<string, ModalityTranscoder>();

  constructor(private readonly store: ConfigStore) {
    this.registerTranscoder({
      id: 'builtin-doc-extractor',
      sourceKind: 'document',
      ready: true,
      async transcode(att) {
        return att.textContent
          ? `[文档 ${att.name}]\n${att.textContent.slice(0, 8000)}`
          : `[文档附件 ${att.name} (${att.mime})，路径：${att.path ?? '未落盘'}]`;
      },
    });
    this.registerTranscoder({
      id: 'builtin-log-extractor',
      sourceKind: 'log',
      ready: true,
      async transcode(att) {
        return `[日志 ${att.name}]\n${(att.textContent ?? '').slice(0, 8000)}`;
      },
    });
  }

  registerTranscoder(t: ModalityTranscoder): void {
    this.transcoders.set(t.id, t);
  }

  listASRProviders(localReady = false): Array<{ id: string; name: string; ready: boolean; mode: 'local-worker' | 'cloud' }> {
    return [
      {
        id: 'local-sherpa-onnx',
        name: '本地离线 SenseVoice-Small (int8)',
        ready: localReady,
        mode: 'local-worker',
      },
    ];
  }

  evaluateRoute(model: ModelProfile, attachment: MediaAttachment): ModalityRouteDecision {
    const cap = model.capabilities;
    if (attachment.kind === 'image' && cap.image) {
      return {
        attachmentId: attachment.id,
        kind: attachment.kind,
        strategy: 'direct-pass',
        reason: `${model.name} 原生支持图片，直接透传`,
      };
    }
    if (attachment.kind === 'audio' && cap.audio) {
      return {
        attachmentId: attachment.id,
        kind: attachment.kind,
        strategy: 'direct-pass',
        reason: `${model.name} 原生支持音频，可直接透传`,
      };
    }
    if (attachment.kind === 'video' && cap.video) {
      return {
        attachmentId: attachment.id,
        kind: attachment.kind,
        strategy: 'direct-pass',
        reason: `${model.name} 原生支持视频，直接透传`,
      };
    }
    if (attachment.kind === 'document' && cap.document) {
      return {
        attachmentId: attachment.id,
        kind: attachment.kind,
        strategy: 'direct-pass',
        reason: `${model.name} 原生支持文档，直接透传`,
      };
    }

    const transcoder = Array.from(this.transcoders.values()).find(
      (t) => t.sourceKind === attachment.kind && t.ready
    );
    if (transcoder) {
      return {
        attachmentId: attachment.id,
        kind: attachment.kind,
        strategy: 'transcode',
        transcoderId: transcoder.id,
        reason: `${model.name} 不原生支持 ${attachment.kind}，自动经 ${transcoder.id} 转译`,
      };
    }

    return {
      attachmentId: attachment.id,
      kind: attachment.kind,
      strategy: 'unsupported',
      reason: `${model.name} 暂不支持 ${attachment.kind} 直传`,
    };
  }

  /**
   * Two-stage Voice & Text Post-Processor:
   * - Stage 1 (0ms): Client glossary replacement + obvious stutter cleanup
   * - Stage 2 (Fast LLM): Specialized disfluency, repetition deduplication,
   *   mid-sentence self-correction resolution, and project-context code-term calibration
   */
  async calibratePrompt(params: {
    rawText: string;
    workspaceName?: string;
    recentFiles?: string[];
    clientPrefs?: Partial<ClientPreferences>;
    postProcessMode?: VoicePostProcessMode;
    useLlm?: boolean;
  }): Promise<{
    calibratedText: string;
    appliedGlossary: Array<{ from: string; to: string }>;
    llmUsed: boolean;
  }> {
    let text = params.rawText.trim();
    const appliedGlossary: Array<{ from: string; to: string }> = [];

    for (const rule of params.clientPrefs?.glossary ?? []) {
      if (!rule.from || !rule.to) continue;
      if (text.includes(rule.from)) {
        text = text.split(rule.from).join(rule.to);
        appliedGlossary.push(rule);
      }
    }

    const mode: VoicePostProcessMode =
      params.postProcessMode ??
      params.clientPrefs?.voicePostProcessMode ??
      (params.clientPrefs?.calibrationMode === 'prompt-enhance' ? 'prompt-refine' : 'clean-fluent');

    if (mode === 'raw' || !params.useLlm || !text) {
      return { calibratedText: text, appliedGlossary, llmUsed: false };
    }

    const claudeEnv = this.store.getClaudeSettingsEnv();
    const apiKey = claudeEnv.ANTHROPIC_AUTH_TOKEN || process.env.DEEPSEEK_API_KEY;
    if (!apiKey) {
      return { calibratedText: text, appliedGlossary, llmUsed: false };
    }

    const sysPrompt =
      mode === 'prompt-refine'
        ? [
            '你是移动端语音编程指令的后处理器。用户口语可能存在断断续续、反复重复、犹豫口癖和说到一半自我否定改口的情况。',
            '请严格执行以下处理：',
            '1. 删除所有语气词与停顿口癖（如：呃、嗯、那个、就是说、然后呢、对对对）。',
            '2. 合并语义重复的片段，只保留一次清晰表达。',
            '3. 如果用户在句子中途自我纠正或推翻了前面说法（例如“改成A，不对，不要A，改成B”），彻底删除被否定的旧想法，只保留最终意图。',
            '4. 结合提供的项目文件名与技术上下文，修正中英文混合识别错误的编程术语。',
            '5. 整理为简洁、清晰、可直接交给编程助手执行的指令。',
            '禁止输出任何解释、前缀或引号，只输出最终整理后的文本。',
          ].join('\n')
        : [
            '你是移动端语音识别文本的语义后处理器。用户说话可能断断续续、语义重复、夹杂口癖或中途改口。',
            '请严格执行：',
            '1. 去掉口癖与无意义停顿词（呃/嗯/那个/就是/然后）。',
            '2. 合并重复表达的词语或短句（例如“把首页的、把首页那个列表”→“把首页的列表”）。',
            '3. 遇到中途自我纠正或反悔（例如“用卡片，不对别用卡片，还是列表吧”），删除被否定的说法，只保留用户最终确定的意思。',
            '4. 结合项目上下文修正中英文技术术语和标点，但不要凭空扩写用户没提到的需求。',
            '禁止输出任何解释、说明或引号，只输出整理后的最终句子。',
          ].join('\n');

    const ctxHint = [
      params.workspaceName ? `当前项目名: ${params.workspaceName}` : '',
      params.recentFiles?.length ? `项目文件参考: ${params.recentFiles.slice(0, 18).join(', ')}` : '',
    ]
      .filter(Boolean)
      .join('\n');

    const fastModel =
      this.store.get().modelProfiles.find((m) => m.id.includes('flash'))?.model ??
      this.store.get().modelProfiles[0]?.model ??
      'deepseek-flash';

    try {
      const resp = await fetch('https://api.deepseek.com/chat/completions', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${apiKey}`,
        },
        body: JSON.stringify({
          model: fastModel,
          temperature: 0.1,
          messages: [
            { role: 'system', content: sysPrompt },
            { role: 'user', content: ctxHint ? `${ctxHint}\n\n语音原始文本：\n${text}` : text },
          ],
        }),
        signal: AbortSignal.timeout(15000),
      });
      if (!resp.ok) {
        return { calibratedText: text, appliedGlossary, llmUsed: false };
      }
      const json = (await resp.json()) as {
        choices?: Array<{ message?: { content?: string } }>;
      };
      const out = json.choices?.[0]?.message?.content?.trim();
      if (out) {
        return { calibratedText: out, appliedGlossary, llmUsed: true };
      }
    } catch {
      // fall back to glossary-only output
    }
    return { calibratedText: text, appliedGlossary, llmUsed: false };
  }
}
