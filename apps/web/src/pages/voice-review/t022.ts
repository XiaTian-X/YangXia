import { analyzeVoice } from "../../../../../scripts/voice-quality.ts";

// 网页独立冻结的 T022-r1 对照稿。测试同时核对四份库内样例及编排器。
// 编排器的后续文字变更不能悄悄获得现有稿本的校对结论。
export const SCRIPT = "T022-r1";
export const SAMPLE_RATE = 44_100;
export const SECONDS = 50;
const PCM_OFFSET = 62;
export const WAV_BYTES = PCM_OFFSET + SECONDS * SAMPLE_RATE * 2;

export const SECTIONS = [
  {
    start: 0, end: 6, label: "呼吸 · 标准版", column: 0, independent: true,
    original: "吸气，下蹲约 2 秒 → 呼气，站起约 1 秒。",
    script: "吸气，下蹲约 2 秒。呼气，站起约 1 秒。",
  },
  {
    start: 6, end: 18, label: "呼吸 · 其他级别", column: 0, independent: false,
    original: '难度阶梯里"下放 3 秒"那一级，吸气数满 3 秒；"底部停 2 秒"那一级，停住时自然呼吸；不憋气。',
    script: "“下放 3 秒”那级，吸气数满 3 秒。“底部停 2 秒”那级，停住时自然呼吸。别憋气。",
  },
  {
    start: 18, end: 30, label: "做法", column: 1, independent: true,
    original: "双脚比肩略宽、脚尖外展，屁股向后下坐，膝盖顺着脚尖推出去，蹲到大腿与地面平行再站起",
    script: "双脚比肩略宽，脚尖向外。臀部向后下坐，膝盖顺着脚尖方向。大腿与地面平行时站起。",
  },
  {
    start: 30, end: 35, label: "要点", column: 2, independent: true,
    original: "膝盖和脚尖同一个方向；整只脚踩实；胸口朝前、背挺直",
    script: "全脚踩实，胸口朝前，背挺直。",
  },
  {
    start: 35, end: 40, label: "动作提醒", column: 3, independent: true,
    original: "膝盖往里扣；脚跟离地；蹲得太浅",
    script: "膝盖别内扣，脚跟别抬，别蹲太浅。",
  },
  {
    start: 40, end: 43, label: "发力", column: 4, independent: true,
    original: "脚跟发力站起",
    script: "脚跟发力站起。",
  },
  {
    start: 43, end: 49, label: "结束提醒", column: 4, independent: true,
    original: "觉得头晕、手麻，就停下来正常呼吸。",
    script: "觉得头晕、手麻，就停下来正常呼吸。",
  },
] as const;

export interface ReviewAudio {
  wav: Blob;
  samples: Float32Array;
  peaks: number[];
  quality: { part: number; notes: string[] }[] | null;
}

const advice: Record<string, string> = {
  NO_SPEECH: "声音太短或太轻，请确认整句都能听清。",
  CLIPPING: "音量可能过大，请听有没有破音。",
  ABRUPT_START: "开头声音突变，请听第一个字是否完整。",
  ABRUPT_END: "结尾声音突变，请听最后一个字是否完整。",
  LATE_START: "开口较晚，请听开头是否停得太久。",
  INNER_PAUSE: "句中停顿较长，请听前后能否连贯。",
  WINDOW_TAIL: "接近段末仍有声音，请听是否挤到下一段。",
  REPEATED_PCM: "有声音片段重复，请对照原文核听。",
};

// 新打包工具的判据只给本人录音提供复听线索。即使旁路检测不可用，也沿用原格式校验与本人校对。
function qualityNotes(view: DataView): ReviewAudio["quality"] {
  try {
    return SECTIONS.flatMap(({ start, end }, i) => {
      const pcm = new Int16Array((end - start) * SAMPLE_RATE);
      const offset = PCM_OFFSET + start * SAMPLE_RATE * 2;
      for (let n = 0; n < pcm.length; n++) pcm[n] = view.getInt16(offset + n * 2, true);
      const { issues } = analyzeVoice(pcm, SAMPLE_RATE, "explanation");
      const notes = [...new Set(issues.map(issue => advice[issue.code] ?? issue.message))];
      return notes.length ? [{ part: i + 1, notes }] : [];
    });
  } catch {
    return null;
  }
}

const invalid = "请选择编排器直接下载的完整试听稿。请勿剪辑、转码或改动文件内容。";
const segment = "这是分段录音。请回到编排器的「自己录讲解」，采用七段后下载完整试听稿。";

// 此入口只接受编排器的规范格式。固定位置之前先逐项验证块名、长度、顺序和 RIFF 实际大小。
// 不允许附加文件标签、重复块、伪造的标识或从文件名推断。与可接收外录的分段导入器分开。
export async function readReviewAudio(file: Blob): Promise<ReviewAudio> {
  if (file.size < PCM_OFFSET || file.size > WAV_BYTES) throw new Error(invalid);
  const raw = await file.arrayBuffer();
  const view = new DataView(raw);
  const name = (offset: number, text: string) =>
    [...text].every((c, i) => view.getUint8(offset + i) === c.charCodeAt(0));
  const u32 = (offset: number) => view.getUint32(offset, true);
  const u16 = (offset: number) => view.getUint16(offset, true);
  if (!name(0, "RIFF") || u32(4) !== raw.byteLength - 8 || !name(8, "WAVEfmt ") ||
      u32(16) !== 16 || u16(20) !== 1 || u16(22) !== 1 || u32(24) !== SAMPLE_RATE ||
      u32(28) !== 2 * SAMPLE_RATE || u16(32) !== 2 || u16(34) !== 16 ||
      !name(36, "yxsg") || u32(40) !== 10 || !name(54, "data") ||
      u32(58) !== raw.byteLength - PCM_OFFSET) throw new Error(invalid);
  if (!name(44, SCRIPT + "/00")) {
    if (name(44, SCRIPT + "/0") && view.getUint8(53) >= 49 && view.getUint8(53) <= 55) throw new Error(segment);
    throw new Error("稿本或段号不匹配。请使用 T022-r1 的完整试听稿。");
  }
  if (raw.byteLength !== WAV_BYTES) throw new Error("完整试听稿应为 50 秒。请在编排器中重新下载。");

  const samples = new Float32Array(SECONDS * SAMPLE_RATE);
  const peaks = Array<number>(100).fill(0);
  // 只检查有没有信号。语义、每句起止、是否为本人录音需要制作者复听核对。
  for (const [i, part] of SECTIONS.entries()) {
    // 与服务端按段起点对齐的 100 ms 均方门槛一致。
    const frame = SAMPLE_RATE / 10;
    let sum = 0, audible = false;
    for (let n = part.start * SAMPLE_RATE; n < part.end * SAMPLE_RATE; n++) {
      const value = view.getInt16(PCM_OFFSET + n * 2, true);
      samples[n] = value / 32768;
      sum += samples[n] * samples[n];
      if ((n + 1) % frame === 0) {
        if (sum / frame >= 1e-7) audible = true;
        sum = 0;
      }
      const bar = Math.floor(n * 2 / SAMPLE_RATE);
      peaks[bar] = Math.max(peaks[bar], Math.abs(samples[n]));
    }
    if (!audible) throw new Error(`第 ${i + 1} 段「${part.label}」没有检测到声音。请回编排器补录这一段，再下载完整试听稿。`);
  }
  const tail = SECTIONS[SECTIONS.length - 1].end * SAMPLE_RATE;
  if (new Uint8Array(raw, PCM_OFFSET + 2 * tail).some(b => b !== 0)) {
    throw new Error("最后一秒应留白。请检查结束提醒，再从编排器下载完整试听稿。");
  }
  // 只交付刚才读到并校验的字节，与试听复用同一份内容。不传原文件名或文件句柄。
  return { wav: new Blob([raw], { type: "audio/wav" }), samples, peaks, quality: qualityNotes(view) };
}
