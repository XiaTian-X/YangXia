// 只分析单条最终采样率的干声，不剪音、不调用识别器。位置均相对于本条，区间左闭右开。
import { numberTokens } from "../packages/course-core/src/voice.ts";

export type VoiceIssue = {
  severity: "error" | "review";
  code: string;
  message: string;
  atMs?: number;
};

export type VoiceMetrics = {
  peakDbfs: number | null;
  activeRmsDbfs: number | null;
  activeMs: number;
  firstMs: number | null;
  endMs: number | null;
  longestPauseMs: number;
  maxFullScaleRun: number;
  activeRanges: { startSample: number; endSample: number }[];
};

const fullScale = 32768;
const frameThreshold = fullScale ** 2 * 10 ** (-50 / 10);
const minSample = Math.ceil(Math.sqrt(frameThreshold));
const dbfs = (value: number) => value > 0 ? 20 * Math.log10(value / fullScale) : null;

// 查相邻整段的精确拷贝。用有声区内稀疏的三点定位，逐采样向前后核实一整个周期。
// 不要求拷贝处对齐 10 ms 边界。只报首处长重复，不推断它是否符合原稿。
function repeatedPart(pcm: Int16Array, rate: number, ranges: VoiceMetrics["activeRanges"]) {
  const anchors = new Map<number, number>();
  const step = Math.floor(rate / 10);
  const minimum = Math.ceil(rate * 0.3);
  let next = 0;
  for (let i = 0; i < pcm.length - 2; i++) {
    const a = pcm[i], b = pcm[i + 1], c = pcm[i + 2];
    if (Math.abs(a) < minSample || (a === b && b === c)) continue;
    const key = (a * 65536 + b) * 65536 + c;
    const prev = anchors.get(key);
    if (prev !== undefined && i - prev >= minimum) {
      anchors.delete(key);
      const period = i - prev;
      let start = prev;
      while (start > 0 && pcm[start - 1] === pcm[start - 1 + period]) start--;
      if (start + 2 * period <= pcm.length) {
        let k = prev;
        while (k < start + period && pcm[k] === pcm[k + period]) k++;
        if (k >= start + period) {
          // 重复的静音不算入 300 毫秒有效声音。
          const voiced = ranges.reduce((sum, r) =>
            sum + Math.max(0, Math.min(start + period, r.endSample) - Math.max(start, r.startSample)), 0);
          if (voiced >= minimum) return { start, period };
        }
      }
    } else if (i >= next && prev === undefined) {
      anchors.set(key, i);
      next = i + step;
    }
  }
}

export function analyzeVoice(
  pcm: Int16Array, rate: number, kind: "explanation" | "short", windowSamples = pcm.length,
): { metrics: VoiceMetrics; issues: VoiceIssue[] } {
  if (!Number.isSafeInteger(rate) || rate < 100 || !Number.isSafeInteger(windowSamples) || windowSamples < 0) {
    throw new Error("请核对采样率和可用窗口的采样点数。");
  }
  const issues: VoiceIssue[] = [];
  const ms = (sample: number) => Math.round(sample * 1_000_000 / rate) / 1000;
  const review = (code: string, message: string, atMs: number) =>
    issues.push({ severity: "review", code, message, atMs });
  const error = (code: string, message: string) => issues.push({ severity: "error", code, message });

  if (pcm.length > windowSamples) {
    error("OVER_WINDOW", `共 ${pcm.length} 个采样点，超过上限 ${windowSamples}，请按原窗口重做。`);
  }
  let peak = 0, run = 0, maxFullScaleRun = 0, firstClip = -1;
  for (let i = 0; i < pcm.length; i++) {
    const value = pcm[i];
    peak = Math.max(peak, Math.abs(value));
    run = value === -32768 || value === 32767 ? run + 1 : 0;
    if (run === 3 && firstClip < 0) firstClip = i - 2;
    maxFullScaleRun = Math.max(maxFullScaleRun, run);
  }
  if (firstClip >= 0) {
    review("CLIPPING", `连续满幅最长 ${maxFullScaleRun} 个样点，达到 3 个，请听是否削波。`, ms(firstClip));
  }
  // 与零拼接时达到满幅的 5% 先提示复听，不自动做淡入淡出。
  if (Math.abs(pcm[0]) >= fullScale * 0.05) review("ABRUPT_START", "起点突变，请听有无爆音或缺字头。", 0);
  if (Math.abs(pcm[pcm.length - 1]) >= fullScale * 0.05) {
    review("ABRUPT_END", "末点突变，请听有无爆音或缺字尾。", ms(pcm.length - 1));
  }

  // 10 ms 帧的两个边界分别向下取整。22,050 Hz 交替使用 220 和 221 个样点。
  const activeRanges: VoiceMetrics["activeRanges"] = [];
  let energy = 0, active = 0, consecutive = 0, longest = 0;
  let longestPauseMs = 0;
  const pauseLimit = kind === "short" ? 100 : 800;
  for (let frame = 0, start = 0; start < pcm.length; frame++) {
    const boundary = Math.floor((frame + 1) * rate / 100);
    const end = Math.min(boundary, pcm.length);
    let sum = 0, hits = 0;
    for (let i = start; i < end; i++) {
      sum += pcm[i] ** 2;
      if (Math.abs(pcm[i]) >= minSample) hits++;
    }
    const audible = sum >= (end - start) * frameThreshold;
    // 只有一个非弱样点的点击、末尾不足一帧的残片都不作完整发声帧。
    consecutive = audible && hits > 1 && end === boundary ? consecutive + 1 : 0;
    longest = Math.max(longest, consecutive);
    if (audible) {
      energy += sum;
      active += end - start;
      const prior = activeRanges.at(-1);
      if (prior?.endSample === start) {
        prior.endSample = end;
      } else {
        if (prior) {
          const pause = ms(start - prior.endSample);
          longestPauseMs = Math.max(longestPauseMs, pause);
          if (pause > pauseLimit) {
            review("INNER_PAUSE", `句中停顿约 ${pause} 毫秒，超过 ${pauseLimit} 毫秒，请核对前后衔接。`, ms(prior.endSample));
          }
        }
        activeRanges.push({ startSample: start, endSample: end });
      }
    }
    start = end;
  }
  const firstMs = active ? ms(activeRanges[0].startSample) : null;
  const endMs = active ? ms(activeRanges.at(-1)!.endSample) : null;
  if (kind === "short") {
    // 保持 android-voice-pack.ts 的 checkSignal 门槛。首个样点与有声帧起点不能混用。
    const threshold = Math.max(100, peak * 0.01);
    let first = pcm.length, count = 0;
    for (let i = 0; i < pcm.length; i++) {
      if (Math.abs(pcm[i]) >= threshold) {
        first = Math.min(first, i);
        count++;
      }
    }
    if (count < rate * 0.02) error("SHORT_SIGNAL", `有效样点 ${count} 个，须至少 ${Math.ceil(rate * 0.02)} 个（20 毫秒），请重录。`);
    if (count && first > rate * 0.1) error("SHORT_LATE", `起声 ${ms(first)} 毫秒，超过 100 毫秒，请重录。`);
    if (!active && count >= rate * 0.02) review("LOW_SIGNAL", "没有达到 −50 dBFS 的有声帧，请核对音量。", 0);
  } else {
    if (longest < 3) error("NO_SPEECH", `有效发声最长连续 ${longest} 帧，须至少 3 个相邻的 10 毫秒帧，请核对原件并重录。`);
    if (firstMs !== null && firstMs > 300) review("LATE_START", `首声约 ${firstMs} 毫秒，超过 300 毫秒，请听是否迟到。`, firstMs);
    if (endMs !== null && activeRanges.at(-1)!.endSample > windowSamples - rate * 0.03) {
      review("WINDOW_TAIL", "窗口最后 30 毫秒仍有声，请听尾音与下句是否挤在一起。", Math.max(0, ms(windowSamples) - 30));
    }
    const repeat = repeatedPart(pcm, rate, activeRanges);
    if (repeat) {
      const at = ms(repeat.start + repeat.period);
      review("REPEATED_PCM", `从 ${ms(repeat.start)} 到 ${at} 毫秒的声音疑似紧接着重复到 ${ms(repeat.start + 2 * repeat.period)} 毫秒，请对照原文。`, at);
    }
  }
  return {
    metrics: {
      peakDbfs: dbfs(peak), activeRmsDbfs: active ? dbfs(Math.sqrt(energy / active)) : null,
      activeMs: ms(active), firstMs, endMs, longestPauseMs, maxFullScaleRun, activeRanges,
    },
    issues,
  };
}

// 只按已有数词表归一化明确的整数读法。小数点、负号、百分号、前导零不得把别的数字变成原文数字。
function spokenText(text: string) {
  const digits = "零一二三四五六七八九";
  return text.replace(/[０-９]/g, c => String(c.charCodeAt(0) - 0xff10))
    .replace(/(^|\d)[.．](?=\d)/g, "$1点")
    .replace(/\d+/g, n => {
      if (n === "0") return digits[0];
      if (n.startsWith("0")) return n;
      const tokens = numberTokens(Number(n));
      return tokens?.map(key => key === "百" ? key : key.startsWith("10") ? "十" : digits[Number(key)]).join("") ?? n;
    })
    // 不能把分开的两个数（如“十、二”）合成“十二”。
    .replace(/[\s，。！？、：；“”‘’「」《》（）,.!?;:'"()]+/gu, (gap: string, pos: number, source: string) => {
      const numeric = /[零一二三四五六七八九十百两0-9]/;
      return numeric.test(source[pos - 1]) && numeric.test(source[pos + gap.length]) ? "、" : "";
    })
    .replace(/两(?=[秒次个组])/g, "二");
}

// 本地识别文本只有比对价值。未提供可靠识别时只提示本人听辨，相同也不产生通过或授权状态。
export function checkTranscript(expected: string, actual?: string): VoiceIssue[] {
  const review = (code: string, message: string): VoiceIssue => ({ severity: "review", code, message });
  if (expected.length > 512 || (actual?.length ?? 0) > 512) {
    return [review("TRANSCRIPT_LENGTH", "单条文字异常长，请核对稿本和识别结果并由本人复听。")];
  }
  const a = spokenText(expected), b = spokenText(actual ?? "");
  if (!a || !b) return [review("TRANSCRIPT_UNAVAILABLE", "没有可核对的本地识别结果，需本人逐条听辨。")];
  if (a === b) return [];

  // 最小编辑距离，按顺序保留每处否定词和重复，不把无时码的识别结果标到某个毫秒。
  const d = Array.from({ length: a.length + 1 }, () => new Uint16Array(b.length + 1));
  for (let i = a.length; i >= 0; i--) {
    for (let j = b.length; j >= 0; j--) {
      d[i][j] = i === a.length ? b.length - j : j === b.length ? a.length - i : a[i] === b[j]
        ? d[i + 1][j + 1] : 1 + Math.min(d[i + 1][j], d[i][j + 1], d[i + 1][j + 1]);
    }
  }
  const issues: VoiceIssue[] = [];
  let i = 0, j = 0;
  while (i < a.length || j < b.length) {
    if (i < a.length && a[i] === b[j]) { i++; j++; continue; }
    if (i < a.length && j < b.length && d[i][j] === 1 + d[i + 1][j + 1]) {
      issues.push(review("TRANSCRIPT_SUBSTITUTION", `原文按读法对齐后第 ${i + 1} 字「${a[i]}」识别为「${b[j]}」，请本人核听。`));
      i++; j++;
    } else if (i < a.length && d[i][j] === 1 + d[i + 1][j]) {
      const nth = a.slice(0, i + 1).split(a[i]).length - 1;
      issues.push(review("TRANSCRIPT_OMISSION", `原文按读法对齐后第 ${i + 1} 字「${a[i]}」（第 ${nth} 处）可能漏读，请本人核听。`));
      i++;
    } else {
      const start = j;
      do { j++; } while (j < b.length && d[i][j] === 1 + d[i][j + 1]);
      const extra = b.slice(start, j);
      const repeat = b.slice(0, start).endsWith(extra) || b.slice(j).startsWith(extra);
      issues.push(review(repeat ? "TRANSCRIPT_REPEAT" : "TRANSCRIPT_INSERTION",
        `识别结果按读法对齐后第 ${start + 1} 字起可能${repeat ? "重复" : "多读"}「${extra}」，请本人核听。`));
    }
  }
  return issues;
}
