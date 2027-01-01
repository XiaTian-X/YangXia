// 受控动作讲解稿本注册表（服务端、CLI 发布器与协议校验共用真源）。
// 新增讲解稿本只需在此登记经核对的规格（原文哈希、时窗切点、独立恢复句起点），无需数据库迁移或改路由。
// 注意：T009、T062–T064 原文歧义未核清前严禁入表；不得仅凭动作标题宽松匹配。

export const VOICE_SAMPLE_RATE = 44_100;
export const DEFAULT_SCRIPT_ID = "T022-r1";
export const DEFAULT_TIMBRE = "default";

const SCRIPT_ID_RE = /^[A-Z][0-9]{2,3}-r[1-9][0-9]{0,2}$/;
const TIMBRE_ID_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;

export function isValidScriptIdFormat(id: string): boolean {
  return SCRIPT_ID_RE.test(id);
}

export function isValidTimbreId(id: string): boolean {
  return id !== "null" && TIMBRE_ID_RE.test(id);
}

export interface VoiceScriptSection {
  readonly start: number;
  readonly end: number;
  /** 完整校对栏标题（如「呼吸 · 标准版」）。 */
  readonly label: string;
  /** 校验报错短标签（与既有测试断言保持一致，如「标准版呼吸」「动作提醒」）。 */
  readonly shortLabel: string;
  /** 对应要领卡五栏下标：0 呼吸、1 做法、2 要点、3 错误、4 发力。 */
  readonly column: 0 | 1 | 2 | 3 | 4;
  /** 暂停或跨进程中断后是否允许从该句起点独立恢复播放。 */
  readonly independent: boolean;
  readonly original: string;
  readonly script: string;
  readonly focus: string;
}

export interface VoiceScriptMatchRule {
  readonly planFormat: string;
  readonly templatesVersion: string;
  readonly approvedProducts: ReadonlyMap<string, string>;
  readonly phase: string;
  readonly segmentType: string;
  readonly week?: number;
  readonly day?: string;
  readonly blockKind: "sets" | "circuit";
  readonly exercise: string;
  readonly exerciseName: string;
  readonly mode: "reps" | "timed" | "alternating";
  readonly perSide: boolean;
  readonly alternate: boolean;
  readonly tempo?: {
    readonly start: "up" | "down";
    readonly up: number;
    readonly down: number;
    readonly top?: number;
    readonly bottom?: number;
  };
  readonly cuesHash: string;
  readonly narrationHash: string;
}

export interface VoiceScriptSpec {
  readonly scriptId: string;
  readonly title: string;
  readonly totalSeconds: number;
  /** WAV yxsg 块内完整稿标记（如 "T022-r1/00"）。 */
  readonly yxsgTag: string;
  /** PCM 采样起始字节偏移（含 RIFF 偶字节对齐）。 */
  readonly pcmOffset: number;
  readonly pcmBytes: number;
  readonly wavBytes: number;
  readonly sections: readonly VoiceScriptSection[];
  /** 分段切点（含首 0 与末段结束秒，末段结束至 totalSeconds 须留白静音）。 */
  readonly cuts: readonly number[];
  /** 中断恢复可独立起播的秒数边界（不含 0）。 */
  readonly independentSentences: readonly number[];
  readonly scopeNote: string;
  readonly match: VoiceScriptMatchRule;
}

export function defineVoiceScript(input: {
  scriptId: string;
  title: string;
  totalSeconds: number;
  sections: readonly VoiceScriptSection[];
  scopeNote: string;
  match: VoiceScriptMatchRule;
}): VoiceScriptSpec {
  if (!isValidScriptIdFormat(input.scriptId)) {
    throw new Error(`非法稿本编号：${input.scriptId}`);
  }
  if (!Number.isInteger(input.totalSeconds) || input.totalSeconds < 5 || input.totalSeconds > 300) {
    throw new Error(`非法讲解总秒数：${input.totalSeconds}`);
  }
  if (input.sections.length === 0) {
    throw new Error(`稿本缺少分段定义：${input.scriptId}`);
  }
  const cuts: number[] = [input.sections[0].start];
  if (cuts[0] !== 0) throw new Error(`${input.scriptId} 首段起点必须为 0`);
  for (let i = 0; i < input.sections.length; i++) {
    const s = input.sections[i];
    if (!Number.isInteger(s.start) || !Number.isInteger(s.end) || s.end <= s.start) {
      throw new Error(`${input.scriptId} 第 ${i + 1} 段时窗无效`);
    }
    if (i > 0 && s.start !== input.sections[i - 1].end) {
      throw new Error(`${input.scriptId} 第 ${i + 1} 段未紧接上一段`);
    }
    cuts.push(s.end);
  }
  const lastEnd = cuts[cuts.length - 1];
  if (lastEnd >= input.totalSeconds) {
    throw new Error(`${input.scriptId} 末尾必须至少保留 1 秒留白`);
  }
  const yxsgTag = `${input.scriptId}/00`;
  const tagLen = Buffer.byteLength(yxsgTag, "ascii");
  const pad = tagLen % 2;
  // RIFF(12) + fmt(24) + yxsg(8 + tagLen + pad) + data_header(8)
  const pcmOffset = 44 + 8 + tagLen + pad;
  const pcmBytes = input.totalSeconds * VOICE_SAMPLE_RATE * 2;
  const wavBytes = pcmOffset + pcmBytes;
  const independentSentences = input.sections
    .filter((s) => s.start > 0 && s.independent)
    .map((s) => s.start);

  return {
    scriptId: input.scriptId,
    title: input.title,
    totalSeconds: input.totalSeconds,
    yxsgTag,
    pcmOffset,
    pcmBytes,
    wavBytes,
    sections: input.sections,
    cuts,
    independentSentences,
    scopeNote: input.scopeNote,
    match: input.match,
  };
}

export const T022_R1_SPEC: VoiceScriptSpec = defineVoiceScript({
  scriptId: "T022-r1",
  title: "徒手深蹲",
  totalSeconds: 50,
  scopeNote:
    "仅替换成人居家、纯徒手起始期培训第 1 周「腿臀训练」标准全量课里，一级徒手深蹲原有的 50 秒讲解。普通课不会增加讲解。",
  sections: [
    {
      start: 0,
      end: 6,
      label: "呼吸 · 标准版",
      shortLabel: "标准版呼吸",
      column: 0,
      independent: true,
      original: "吸气，下蹲约 2 秒 → 呼气，站起约 1 秒。",
      script: "吸气，下蹲约 2 秒。呼气，站起约 1 秒。",
      focus: "听清本次是标准版，下一段介绍的其他级别不叠加。",
    },
    {
      start: 6,
      end: 18,
      label: "呼吸 · 其他级别",
      shortLabel: "其他级别呼吸",
      column: 0,
      independent: false,
      original: '难度阶梯里"下放 3 秒"那一级，吸气数满 3 秒；"底部停 2 秒"那一级，停住时自然呼吸；不憋气。',
      script: "“下放 3 秒”那级，吸气数满 3 秒。“底部停 2 秒”那级，停住时自然呼吸。别憋气。",
      focus: "其他级别仅作说明，听清各自的条件和「别憋气」。",
    },
    {
      start: 18,
      end: 30,
      label: "做法",
      shortLabel: "做法",
      column: 1,
      independent: true,
      original: "双脚比肩略宽、脚尖外展，屁股向后下坐，膝盖顺着脚尖推出去，蹲到大腿与地面平行再站起",
      script: "双脚比肩略宽，脚尖向外。臀部向后下坐，膝盖顺着脚尖方向。大腿与地面平行时站起。",
      focus: "脚、膝盖和臀部的方向要读清楚。",
    },
    {
      start: 30,
      end: 35,
      label: "要点",
      shortLabel: "要点",
      column: 2,
      independent: true,
      original: "膝盖和脚尖同一个方向；整只脚踩实；胸口朝前、背挺直",
      script: "全脚踩实，胸口朝前，背挺直。",
      focus: "脚掌、胸口和背部三处要点都要听清。",
    },
    {
      start: 35,
      end: 40,
      label: "动作提醒",
      shortLabel: "动作提醒",
      column: 3,
      independent: true,
      original: "膝盖往里扣；脚跟离地；蹲得太浅",
      script: "膝盖别内扣，脚跟别抬，别蹲太浅。",
      focus: "三处「别」都不能漏，不能听成要做这些动作。",
    },
    {
      start: 40,
      end: 43,
      label: "发力",
      shortLabel: "发力",
      column: 4,
      independent: true,
      original: "脚跟发力站起",
      script: "脚跟发力站起。",
      focus: "听清发力位置。不要挤占下一段的时间。",
    },
    {
      start: 43,
      end: 49,
      label: "结束提醒",
      shortLabel: "结束提醒",
      column: 4,
      independent: true,
      original: "觉得头晕、手麻，就停下来正常呼吸。",
      script: "觉得头晕、手麻，就停下来正常呼吸。",
      focus: "结束提醒要完整，最后一秒留白。",
    },
  ],
  match: {
    planFormat: "yangxia.plans/1",
    templatesVersion: "v2026.12.13",
    approvedProducts: new Map([
      ["18-39岁-居家版", "a18"],
      ["18-39岁-纯徒手版", "a18"],
      ["40-64岁-居家版", "a40"],
      ["40-64岁-纯徒手版", "a40"],
    ]),
    phase: "起始",
    segmentType: "标准",
    week: 1,
    day: "A",
    blockKind: "sets",
    exercise: "squat",
    exerciseName: "徒手深蹲",
    mode: "reps",
    perSide: false,
    alternate: false,
    tempo: { start: "down", up: 1, down: 2 },
    cuesHash: "fd0f354e5d0c0ecc61274100ed0d1cc2930333e4f19419bb3af742a61b261d4a",
    narrationHash: "de39d9bff0248704437dda46ebca90ef931ba8a6b6bfc37afa2719990d9da5a6",
  },
});

const BUILTIN_SCRIPTS: ReadonlyMap<string, VoiceScriptSpec> = new Map([[T022_R1_SPEC.scriptId, T022_R1_SPEC]]);
const extraTestScripts = new Map<string, VoiceScriptSpec>();

export function getVoiceScript(scriptId: string): VoiceScriptSpec | undefined {
  return BUILTIN_SCRIPTS.get(scriptId) ?? extraTestScripts.get(scriptId);
}

export function listVoiceScripts(): VoiceScriptSpec[] {
  return [...BUILTIN_SCRIPTS.values(), ...extraTestScripts.values()];
}

/** 仅供隔离自动化测试验证多稿本与非 50 秒规格，生产环境严禁动态注册未核准稿本。 */
export function registerTestVoiceScript(spec: VoiceScriptSpec): () => void {
  if (BUILTIN_SCRIPTS.has(spec.scriptId)) {
    throw new Error(`不可覆盖内置受控稿本：${spec.scriptId}`);
  }
  extraTestScripts.set(spec.scriptId, spec);
  return () => {
    extraTestScripts.delete(spec.scriptId);
  };
}
