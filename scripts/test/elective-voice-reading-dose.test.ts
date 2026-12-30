import { describe, expect, it } from "vitest";
import { wallOrder } from "./elective-voice-reading-exit.ts";
import { oldReading, route, seatedReadingBudget } from "./elective-voice-reading-seated.ts";
import { countFrames, meterReport, readingSegments } from "./elective-voice-reading-meter.ts";
import { readingComparison, recordedLengths } from "./elective-voice-reading-dose.ts";

// 内存中的几个整数只用于检测 WAVE 结构，单测不调用本机语音引擎，不写媒体。
function fixture() {
  const b = Buffer.alloc(60);
  b.write("RIFF"); b.writeUInt32LE(52, 4); b.write("WAVEfmt ", 8);
  b.writeUInt32LE(16, 16);
  b.writeUInt16LE(1, 20); b.writeUInt16LE(1, 22); b.writeUInt32LE(22050, 24);
  b.writeUInt32LE(44100, 28); b.writeUInt16LE(2, 32); b.writeUInt16LE(16, 34);
  b.write("JUNK", 36); b.writeUInt32LE(1, 40);
  b.write("data", 46); b.writeUInt32LE(6, 50); b.writeInt16LE(-123, 56);
  return b;
}

describe("本机离线讲解的实际采样长度", () => {
  it("按数据块计首尾静默，不把额外的头部或对齐字节算入原声", () => {
    expect(countFrames(fixture())).toMatchObject({ frames: 3, peak: 123 });
    const results = meterReport(() => countFrames(fixture()));
    expect(results.previewFrames).toBe(11 * 3);
    expect(results.requestFrames).toBe(5 * 3);
    expect(results.combinedAudio).toBe(48 / 22050);
    expect(results).toMatchObject({ physicalExit: null, androidAudio: null, humanReading: null,
      realSession: null, publishable: false });
  });
  it("残缺、奇数字节、错采样率、多声道、静音或无读数均不填成可用的时长", () => {
    expect(() => countFrames(fixture().subarray(0, 59))).toThrow();
    for (const [offset, value] of [[50, 5], [50, 16], [24, 44100], [22, 2], [56, 0]] as const) {
      const b = fixture();
      b.writeUInt16LE(value, offset);
      expect(() => countFrames(b)).toThrow();
    }
    expect(() => meterReport(() => ({ frames: 0, peak: 200, pcmSha256: "" }))).toThrow();
  });
  it("原始采样仅绑定这一版、原文字及顺序，改一字、漏段或换序不能复用", () => {
    const rows = readingSegments();
    expect(recordedLengths(oldReading.route)).toBeNull();
    for (const changed of [rows.toReversed(), rows.slice(1), rows.map((s, i) =>
      i === 7 ? { ...s, text: s.text.replace("踝附近", "腕附近") } : s)]) {
      expect(recordedLengths(route, changed)).toBeNull();
    }
    const measured = recordedLengths(route)!;
    expect(measured).toHaveLength(16);
    expect(measured.filter(s => s.name === "椅坐四字").map(s => s.frames)).toEqual([629330, 598844]);
    expect(measured.filter(s => s.kind === "预读").reduce((n, r) => n + r.frames, 0)).toBe(4230320);
    expect(measured.filter(s => s.kind === "点读").reduce((n, r) => n + r.frames, 0)).toBe(2258520);
  });
});

describe("四字手位、剂量分支和重复提示分开", () => {
  it("两种文字只核搭起腿两处相对位置和不下压，保留支撑脚、回正与解除顺序", () => {
    const figure = seatedReadingBudget().rows.find(r => r.name === "椅坐四字")!;
    for (const text of [figure.text, figure.prompt!]) {
      expect(text).toMatch(/踩稳.*搭起的腿，一手在踝附近，另一手在膝附近，不向下压膝.*坐直.*解除.*双脚落地.*坐稳/);
      expect(text).not.toMatch(/左手|右手|轻放大腿|扶住|按住|抓住|承重|托起|抱住|重复|秒|最后三次/);
    }
    expect(oldReading).toMatchObject({ route: "wall-first-seated-v1", previewSeconds: 226, fiveRequests: 116 });
    expect(route).toBe("wall-first-seated-v2");
    expect(figure.previewSeconds - oldReading.figurePreview).toBe(5);
    expect(figure.requestSeconds - oldReading.figureRequest).toBe(6);
  });
  it("增加动作次数只改变纸面对照和回位次数，不触发领呼、倒数或点读", () => {
    const silent = readingComparison([]);
    expect(silent.requestOnly).toEqual({ estimated: 0, localSeconds: 0 });
    expect(silent.humanReading).toBeNull();
    expect(silent.rows.map(x => [x.returns, x.held, x.subtotal])).toEqual([[10,300,600],[12,360,660],[20,600,900]]);
    const one = readingComparison(wallOrder);
    expect(one.previewOnly).toEqual({ estimated: 231, localSeconds: 4230320 / 22050 });
    expect(one.requestOnly).toEqual({ estimated: 122, localSeconds: 2258520 / 22050 });
    expect(one.both).toEqual({ estimated: 353, localSeconds: 6488840 / 22050 });
    expect(one.rows.map(x => x.allInWindow.estimated)).toEqual([247,187,-53]);
    for (const row of one.rows) {
      expect(row.allInWindow.localSeconds).toBeCloseTo(1200 - row.subtotal - one.both.localSeconds, 6);
      expect(row.requestsInWindow.localSeconds).toBeCloseTo(1200 - row.subtotal - one.requestOnly.localSeconds, 6);
      expect(row).toMatchObject({ extraRequestsFromRepetition: 0, fits: null, actualTotalSeconds: null,
        entryAndExitSeconds: null, publishable: false });
    }
  });
  it("每次主动重听单列，回放声长不证明退出或剩余时间足够", () => {
    const repeat = readingComparison([...wallOrder, "椅坐四字"]);
    expect(repeat.requestOnly.localSeconds).toBe((2258520 + 598844) / 22050);
    expect(repeat.rows[2].allInWindow.localSeconds).toBeLessThan(0);
    expect(repeat.physicalExit).toBeNull();
    expect(repeat.androidAudio).toBeNull();
    expect(repeat.rows[2].fits).toBeNull();
  });
});
