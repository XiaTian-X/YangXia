// 浏览器与站点共用。无文件系统或 Android 资源路径依赖。版本变更须同步 Android 及向量测试。
export const SHORT_COMPAT_ID = "22f8f1255793cb8ed503ec632a8aa6a3fabcce67416e1c284155a64e6a7f56e6";
export const MAX_SHORT_SAMPLES = 4_000_000;
export const MAX_SHORT_MANIFEST = 1024 * 1024;
export const MAX_SHORT_UPLOAD = 16 * 1024 * 1024;

const limits: Record<string, number> = {
  "tok:0": 5785, "tok:1": 6434, "tok:2": 7001, "tok:3": 7107, "tok:4": 6747, "tok:5": 6893,
  "tok:6": 7010, "tok:7": 6876, "tok:8": 6662, "tok:9": 7130, "tok:10": 6664, "tok:10_short": 4079,
  "tok:下": 5491, "tok:下一项": 16219, "tok:休息": 10404, "tok:全部完成": 20356, "tok:准备": 10777,
  "tok:吸": 6667, "tok:呼": 6653, "tok:开始": 11188, "tok:慢呼气": 16910, "tok:最后三次": 21610,
  "tok:本组完成": 20354, "tok:深吸气": 16911, "tok:百": 5816, "tok:秒": 6080, "tok:组": 5601,
};
const tokenLimits = Object.keys(limits).sort().map(id => [id, limits[id]]);

// 首版只收已审的 49 种整句的子集。共用同一份精确词元拆法，不能为历史合读或前导零新增别名。
const phrases = new Map<string, string[]>();
function numberParts(n: number): string[] {
  if (n <= 10) return [String(n)];
  if (n >= 100) return ["1", "百", ...(n === 100 ? [] : numberParts(n - 100))];
  return [...(n < 20 ? [] : [String(Math.floor(n / 10))]), ...(n % 10 ? ["10_short", String(n % 10)] : ["10"])];
}
for (const n of [...Array.from({ length: 20 }, (_, i) => 11 + i), 35, 40, 45, 50, 55, 60, 70, 80, 90, 100, 120, 150, 180])
  phrases.set("phrase:" + n, numberParts(n));
for (const n of [5, 10, 15, 20, 30, 45, 60, 90]) phrases.set("phrase:" + n + "秒", [...numberParts(n), "秒"]);
for (const n of [15, 30, 45, 60, 90, 120]) phrases.set("phrase:休息 " + n + " 秒", ["休息", ...numberParts(n), "秒"]);
phrases.set("phrase:准备下一组", ["准备", "下", "1", "组"]);
phrases.set("phrase:准备下一项", ["准备", "下一项"]);

type Category = "cue" | "voice" | "phrase";
type IndexEntry = { offsetSamples: number; lengthSamples: number; category: Category };
type Piece = { id: string; category: Category; frames: number; bytes: Uint8Array };
type Row = [string, Category, number, string];
type Checked = { pieces: Piece[]; timbre: string; pcmSha256: string; phraseCount: number; totalSamples: number };
const enc = new TextEncoder();
function check(ok: unknown, message: string): asserts ok {
  if (!ok) throw new Error("短口令包：" + message);
}
function record(value: unknown): asserts value is Record<string, unknown> {
  check(value && typeof value === "object" && !Array.isArray(value), "清单项目格式错误");
}

function parseManifest(bytes: Uint8Array) {
  check(bytes.length > 0 && bytes.length <= MAX_SHORT_MANIFEST, "索引大小不合要求");
  const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  const parsed: unknown = JSON.parse(text);
  record(parsed);
  // 匹配 JSON 字符串（包括转义的键），不能把两个 ID 静默解析为最后一个。
  const keys: Set<string>[] = [];
  for (const [part] of text.matchAll(/"(?:[^"\\]|\\.)*"\s*:?|[{}]/g)) {
    if (part === "{") keys.push(new Set());
    else if (part === "}") keys.pop();
    else if (part.endsWith(":")) {
      const key: string = JSON.parse(part.slice(0, -1));
      const current = keys.at(-1);
      check(current && !current.has(key), "重复的清单键或口令 ID");
      current.add(key);
    }
  }
  const fields = ["schema", "sampleRate", "channels", "bitDepth", "totalSamples", "totalDurationSec", "timbre",
    "pcmSha256", "cueCount", "voiceCount", "phraseCount", "entries", "voicePack"];
  check(Object.keys(parsed).every(k => fields.includes(k)), "含未登记字段");
  return parsed;
}

function checkSignal(bytes: Uint8Array, id: string) {
  const pcm = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let peak = 0, active = 0, first = bytes.length;
  for (let i = 0; i < bytes.length; i += 2) peak = Math.max(peak, Math.abs(pcm.getInt16(i, true)));
  const floor = Math.max(100, peak * .01);
  for (let i = 0; i < bytes.length; i += 2) {
    if (Math.abs(pcm.getInt16(i, true)) < floor) continue;
    if (active++ === 0) first = i / 2;
  }
  check(active >= 441 && first <= 2205, id + " 有效声音不足或起声过晚");
}

export function checkShortPcm(manifest: Uint8Array, pcm: Uint8Array, timbre: string): Checked {
  const m = parseManifest(manifest);
  check(m.schema === "yangxia.android-audio/1" && m.sampleRate === 22050 && m.channels === 1 && m.bitDepth === 16,
    "须为 22050 Hz、单声道、16 位小端音频");
  check((timbre === "female" || timbre === "male") && m.timbre === timbre, "完整音色标识不一致");
  check(m.voicePack === undefined || typeof m.voicePack === "string" && /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/.test(m.voicePack),
    "语音包标识无效");
  check(typeof m.pcmSha256 === "string" && /^[a-f0-9]{64}$/.test(m.pcmSha256), "缺少有效 PCM 摘要");
  check(typeof m.totalSamples === "number" && Number.isSafeInteger(m.totalSamples) && m.totalSamples > 0 &&
    m.totalSamples <= MAX_SHORT_SAMPLES && m.totalSamples * 2 === pcm.length, "解压帧数不符");
  check(m.totalDurationSec === undefined || typeof m.totalDurationSec === "number" &&
    Math.abs(m.totalDurationSec - m.totalSamples / 22050) <= 0.005001, "总时长与实际帧数不符");
  const count = m.phraseCount ?? 0;
  check(m.cueCount === 16 && m.voiceCount === 27 && m.phraseCount !== null && typeof count === "number" &&
    Number.isSafeInteger(count) && count >= 0 && count <= 49, "分类数量不符");
  record(m.entries);
  const rows = Object.entries(m.entries);
  check(rows.length === 43 + count, "实收条目数量不符");
  const pieces = rows.map(([id, entry]) => {
    record(entry);
    const { category, offsetSamples: start, lengthSamples: n } = entry as IndexEntry;
    check(Object.keys(entry).length === 3 && Number.isSafeInteger(start) && Number.isSafeInteger(n) && start >= 0 &&
      n > 0 && start + n <= pcm.length / 2, "片段越界或索引格式不符");
    const bytes = pcm.subarray(start * 2, (start + n) * 2);
    if (category === "voice") check(Object.hasOwn(limits, id) && n <= limits[id], "词元或时长预算不符：" + id);
    else if (category === "phrase") check(phrases.has(id), "不在口令范围：" + id);
    else check(category === "cue" && /^(cue|breath)_[a-z0-9_]+$/.test(id), "未知分类或提示音");
    if (category !== "cue") checkSignal(bytes, id);
    return { id, category, frames: n, bytes, start };
  });
  let cursor = 0;
  for (const p of pieces.sort((a, b) => a.start - b.start)) {
    check(p.start === cursor, "片段重叠或不连续");
    cursor += p.frames;
  }
  check(cursor === m.totalSamples, "存在多余样点");
  const words = new Map(pieces.filter(p => p.category === "voice").map(p => [p.id, p.frames]));
  const sentences = pieces.filter(p => p.category === "phrase");
  check(words.size === 27 && sentences.length === count, "缺词元或整句数量不符");
  for (const { id, frames } of sentences) {
    let budget = 0;
    for (const token of phrases.get(id)!) {
      const n = words.get("tok:" + token)!;
      budget += n - Math.min(265, Math.floor(Math.min(budget, n) / 2));
    }
    check(frames <= budget, id + " 超出实际拼读预算");
  }
  // 白名单仅用 ASCII 和基本汉字，其码元序与 UTF-8 无符号字节序一致，禁用 localeCompare。
  pieces.sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  return { pieces, timbre, pcmSha256: m.pcmSha256, phraseCount: count, totalSamples: m.totalSamples };
}

export function shortFingerprintInputs(checked: Checked, digests: string[]) {
  check(digests.length === checked.pieces.length, "片段摘要缺失");
  const rows: Row[] = checked.pieces.map((p, i) => [p.id, p.category, p.frames, digests[i]]);
  const cues = rows.filter(r => r[1] === "cue");
  const voices = rows.filter(r => r[1] !== "cue");
  return {
    content: enc.encode(JSON.stringify(["yx.short.content/1", 22050, 1, 16, "LE", voices])),
    compat: enc.encode(JSON.stringify(["yx.short.compat/1", "training-27-49/1", "cosine-12ms-v1",
      "android-beat/1", tokenLimits, cues])),
  };
}

/** 管理端只读预检。由调用方限制压缩输入并在解压流累计到 800 万字节时封顶。 */
export async function inspectShortPcm(manifest: Uint8Array, pcm: Uint8Array, timbre: string) {
  async function hash(bytes: Uint8Array) {
    const digest = await crypto.subtle.digest("SHA-256", new Uint8Array(bytes));
    return Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, "0")).join("");
  }
  const c = checkShortPcm(manifest, pcm, timbre);
  const pcmSha256 = await hash(pcm);
  check(pcmSha256 === c.pcmSha256, "PCM 摘要不符");
  const input = shortFingerprintInputs(c, await Promise.all(c.pieces.map(p => hash(p.bytes))));
  const compatId = await hash(input.compat);
  check(compatId === SHORT_COMPAT_ID, "与当前应用的提示音或播放预算不符");
  return { timbre, contentId: await hash(input.content), compatId, manifestSha256: await hash(manifest), pcmSha256,
    phraseCount: c.phraseCount, totalSamples: c.totalSamples, pcmBytes: pcm.length, manifestBytes: manifest.length };
}
