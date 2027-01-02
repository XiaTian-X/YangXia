import { expect, it } from "vitest";
import { voiceTokens } from "../../packages/course-core/src/voice.ts";
import { analyzeAssembly } from "../voice-assembly-audio.ts";
import { syntheticRequest, syntheticWavs } from "./voice-assembly-fixture.ts";

// 逐帧对照 Android 的 12 毫秒余弦淡接，保留重复词元，每个接缝都按累计结果取整。
function splice(left: Int16Array, right: Int16Array) {
  const overlap = Math.min(265, Math.floor(Math.min(left.length, right.length) / 2));
  const at = left.length - overlap;
  const out = new Int16Array(at + right.length);
  out.set(left);
  out.set(right, at);
  for (let i = 0; i < overlap; i++) {
    const f = (1 + Math.cos((i + .5) * Math.PI / overlap)) / 2;
    out[at + i] = Math.round(left[at + i] * f + right[i] * (1 - f));
  }
  return out;
}

function pcm16(samples: Int16Array) {
  const data = Buffer.alloc(samples.length * 2);
  for (let i = 0; i < samples.length; i++) data.writeInt16LE(samples[i], i * 2);
  return data;
}

it.each(["male", "female"] as const)("%s · 按原编号复听 49 条拼读，撤句不跳项，原拍同步改用拼读", timbre => {
  const request = syntheticRequest(timbre);
  const wavs = syntheticWavs(request);
  // 同名的第 27 个整句文件分属不同读数。撤掉另一个读数，检查后续槽位不会前移。
  const male = timbre === "male";
  const slot54 = male ? "phrase:70" : "phrase:27";
  expect(request.items[53]).toMatchObject({ id: slot54, file: "phrase-27.wav" });
  wavs.delete(male ? "phrase:27" : "phrase:70");
  wavs.delete(male ? "phrase:11" : "phrase:12");
  const { clips, units, files } = analyzeAssembly(request, wavs);
  const index = new Map(units.map(u => [u.id, u]));
  const audio = (id: string) => files.get(index.get(id)!.file)!.subarray(44);
  expect(index.size).toBe(units.length);
  expect(index.get("item-54")?.itemIds).toEqual([slot54]);
  expect(units.filter(u => u.kind === "splice")).toHaveLength(49);
  expect(units.filter(u => u.kind === "context")).toHaveLength(21);

  const sequence: Buffer[] = [];
  for (const [i, item] of request.items.entries()) {
    if (i) sequence.push(Buffer.alloc(11025 * 2));
    const single = "item-" + (i + 1);
    const joined = "splice-" + (i + 1);
    if (item.id.startsWith("phrase:")) {
      const tokens = voiceTokens(item.text)!.map(k => "tok:" + k);
      expect(index.get(joined)?.itemIds).toEqual(tokens);
      const expected = tokens.map(k => clips.get(k)!).reduce(splice);
      expect(audio(joined).equals(pcm16(expected)), item.id).toBe(true);
    }
    if (wavs.has(item.id)) {
      expect(index.get(single)?.itemIds).toEqual([item.id]);
      expect(audio(single).equals(pcm16(clips.get(item.id)!)), single).toBe(true);
      sequence.push(audio(single));
    } else {
      expect(index.has(single)).toBe(false);
      expect(clips.has(item.id)).toBe(false);
      sequence.push(audio(joined));
    }
  }
  expect(audio("sequence").equals(Buffer.concat(sequence))).toBe(true);

  // 两个片段都含十一至十三，包内读法前面多一个独立十。只撤掉的那一拍应与强制拼读逐帧相同。
  const actual = audio("context-teens-pack");
  const reference = audio("context-teens");
  const step = 3 * 22050 * 2;
  for (let i = 0; i < 3; i++) {
    const same = actual.subarray((i + 1) * step, (i + 2) * step).equals(reference.subarray(i * step, (i + 1) * step));
    expect(same, "读数 " + (11 + i)).toBe(i === (male ? 0 : 1));
  }
});
