// 三站两坐历史稿的三种占时假设，均未纳入正式排课。
// 运行 node scripts/test/elective-voice-reading-dose.ts 查看不含媒体的核对表。
import { createHash } from "node:crypto";
import { wallOrder } from "./elective-voice-reading-exit.ts";
import { rate, readingSegments } from "./elective-voice-reading-meter.ts";
import { route } from "./elective-voice-reading-seated.ts";

// 2026-12-29，本机 macOS 27.3.1 / Tingting 默认语速，两次独立逐句测定。
// 运行同目录的 elective-voice-reading-meter.ts --local-meter 可在具备条件的主机重测。
// 含首尾静默，原始输出报告 SHA-256 bd3e82e97c190054d766e7b6f3496d04cbadaecb9e144a39cb1abcd5147967d1
const frames = [847402, 409827, 162108, 340195, 175676, 418019, 313116, 629330, 220476,
  504915, 209256, 368479, 372764, 386382, 598844, 532051] as const;
export const archivedTextKey = "7332c7e8f70f9b55c6cbfe281ffee6b0a202027b34cf1c222d1245251b87e0e2";
const sha = (s: string) => createHash("sha256").update(s).digest("hex");

export function recordedLengths(version: string, segments = readingSegments()) {
  const key = sha(JSON.stringify(segments.map(r => [r.kind, r.name, sha(r.text)])));
  if (version !== "wall-first-seated-v2" || key !== archivedTextKey || segments.length !== frames.length) return null;
  return segments.map(({ kind, name, estimated }, i) => ({
    name, kind, estimated, frames: frames[i], localSeconds: frames[i] / rate,
  }));
}

// 30 秒仅为原研究的单项纸面对照。昆士兰的四字示例列有重复，不能据此更改其余四项。
// https://hw.qld.gov.au/physical-activity/seated-figure-4-stretch/
// https://extension.oregonstate.edu/sites/extd8/files/documents/8836/walkwitheaseleaderguide.pdf#page=10
// 不将换到另一侧解释成同侧已多做一遍，也不指定重复的先后、休息或替换动作。
export const comparisons = [
  { variant: "原对照", name: "每侧一次对照", repeats: [1, 1, 1, 1, 1] },
  { variant: "仅四字重复", name: "仅四字每侧两次对照", repeats: [1, 1, 1, 2, 1] },
  { variant: "五项均重复", name: "五项每侧两次对照", repeats: [2, 2, 2, 2, 2] },
] as const;

export function paperCost({ repeats }: typeof comparisons[number]) {
  const returns = repeats.reduce((n, x) => n + 2 * x, 0);
  const held = returns * 30;
  return { returns, held, subtotal: 300 + held };
}

// 只核自愿点读发生了几次。每一笔都来自显式输入，不能从动作、左右或保持结束推断点读。
// 部分播放按已测区间单独核，不能拿整句样本去填被打断的时长。
export function readingComparison(requests: readonly typeof wallOrder[number][]) {
  const sample = recordedLengths(route);
  if (!sample) throw Error("文字或版本变化，须重测后再比对");
  const preview = sample.filter(r => r.kind === "预读");
  const requested = requests.map(name => {
    const row = sample.find(r => r.kind === "点读" && r.name === name);
    if (!row) throw Error("不能套用其他提示");
    return row;
  });
  const sum = (rows: typeof sample) => ({
    estimated: rows.reduce((s, x) => s + x.estimated, 0),
    localSeconds: rows.reduce((s, x) => s + x.frames, 0) / rate,
  });
  const previewOnly = sum(preview), requestOnly = sum(requested), both = sum([...preview, ...requested]);
  const rows = comparisons.map(scenario => {
    const { name } = scenario;
    const { returns, held, subtotal } = paperCost(scenario);
    // 1200 秒是申请核对的原恢复窗。两列均未计正文、设备启动、重听等待和身体实际移动。
    const residual = (readings: typeof both) => ({
      estimated: 1200 - subtotal - readings.estimated,
      localSeconds: 1200 - subtotal - readings.localSeconds,
    });
    return {
      name, returns, held, subtotal, entryAndExitSeconds: null, actualTotalSeconds: null,
      extraRequestsFromRepetition: 0, requestsInWindow: residual(requestOnly),
      allInWindow: residual(both), fits: null, publishable: false,
    };
  });
  return { route, previewOnly, requestOnly, both, rows, physicalExit: null, humanReading: null, androidAudio: null };
}

if (import.meta.main) {
  console.log("三站两坐历史稿，仅作文字和占时对照。未经专业审核，不是医学建议，不能替代医生的判断。");
  console.table(recordedLengths(route));
  console.dir(readingComparison(wallOrder), { depth: null });
}
