// 为复核者提供原拍试听，不写课表、播放进度或正式讲解标记。
import { readFileSync } from "node:fs";
import { gunzipSync, gzipSync } from "node:zlib";
import { shortContexts } from "./voice-context.ts";
import { previewWav } from "./voice-pcm.ts";
import { pretty, requireVoice, sha } from "./voice-io.ts";
import { assetDir, baseline, type RequestItem, type VoiceRequest } from "./voice-request.ts";
import type { VoiceReviewUnit } from "./voice-candidate-schema.ts";

export function baseClips() {
  const pcm = gunzipSync(readFileSync(new URL("audio_pcm.gz", assetDir)));
  requireVoice(sha(pcm) === baseline.pcmSha256, "手机内置基线损坏。");
  const clips = new Map<string, Int16Array>();
  for (const [id, { offsetSamples, lengthSamples }] of Object.entries(baseline.entries)) {
    const samples = new Int16Array(lengthSamples);
    for (let i = 0; i < samples.length; i++) samples[i] = pcm.readInt16LE((offsetSamples + i) * 2);
    clips.set(id, samples);
  }
  return clips;
}

export function shortPack(clips: ReadonlyMap<string, Int16Array>, timbre: string, files: Map<string, Buffer>) {
  const entries: typeof baseline.entries = {};
  const parts: Buffer[] = [];
  let totalSamples = 0, phraseCount = 0;
  for (const [id, samples] of clips) {
    const category = id.startsWith("tok:") ? "voice" : id.startsWith("phrase:") ? "phrase" : "cue";
    if (category === "phrase") phraseCount++;
    entries[id] = { offsetSamples: totalSamples, lengthSamples: samples.length, category };
    parts.push(previewWav(samples, 22050).subarray(44));
    totalSamples += samples.length;
  }
  const pcm = Buffer.concat(parts);
  files.set("android/audio_manifest.json", pretty({
    schema: "yangxia.android-audio/1", sampleRate: 22050, channels: 1, bitDepth: 16, totalSamples,
    totalDurationSec: Number((totalSamples / 22050).toFixed(2)), cueCount: 16, voiceCount: 27, phraseCount,
    timbre, pcmSha256: sha(pcm), entries,
  }));
  files.set("android/audio_pcm.gz", gzipSync(pcm, { level: 9 }));
}

export function concatenate(parts: Int16Array[]) {
  const out = new Int16Array(parts.reduce((n, p) => n + p.length, 0));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

export function makeReview(request: VoiceRequest, clips: Map<string, Int16Array>, complete: boolean, files: Map<string, Buffer>) {
  const units: VoiceReviewUnit[] = [];
  const rate = request.outputRate;
  function add(id: string, kind: VoiceReviewUnit["kind"], label: string, text: string, itemIds: string[], pcm: Int16Array) {
    const file = "review/u" + String(units.length + 1).padStart(3, "0") + ".wav";
    const wav = previewWav(pcm, rate);
    files.set(file, wav);
    units.push({ id, kind, label, text, itemIds, file, sha256: sha(wav), durationMs: Math.round(pcm.length * 1000 / rate) });
  }
  const order: RequestItem[] = [];
  const singles: Int16Array[] = [];
  const long = request.kind === "explanation";
  for (const [i, item] of request.items.entries()) {
    if (!clips.has(item.id) || item.independent === false) continue;
    const group = [item];
    const next = request.items[i + 1];
    if (next?.independent === false && clips.has(next.id)) group.push(next);
    const parts = group.map(section => {
      const pcm = clips.get(section.id)!;
      if (!long) return pcm;
      const padded = new Int16Array(section.maxFrames);
      padded.set(pcm);
      return padded;
    });
    const ids = group.map(v => v.id);
    const label = long ? "讲解 " + ids.map(id => id.slice(-2)).join(" + ") :
      item.id === "tok:10_short" ? "拼读用短十" : (item.id.startsWith("phrase:") ? "整句 " : "短词 ") + item.text;
    add("item-" + (i + 1), "item", label, group.map(v => v.text).join(""), ids, concatenate(parts));
    order.push(...group);
    if (!long && singles.length) singles.push(new Int16Array(rate / 2));
    singles.push(...parts);
  }
  if (order.length) {
    if (long && order.at(-1)?.id === "T022-r1/07") singles.push(new Int16Array(rate));
    const label = complete ? (long ? "整稿 · 50 秒" : "全部短口令 · 逐条连听") : "试样连听 · 仅已核条目";
    const audio = concatenate(singles);
    if (long && complete) requireVoice("totalFrames" in request && audio.length === request.totalFrames, "讲解成品时长不符。");
    add(complete ? "full" : "sequence", complete ? "full" : "context", label,
      order.map(v => v.text).join(long ? "" : "、"), order.map(v => v.id), audio);
  }
  if (!long) {
    const base = baseClips();
    const bank = new Map([...base].filter(([id]) => baseline.entries[id].category === "cue"));
    for (const [id, audio] of clips) bank.set(id, audio);
    if (complete) shortPack(bank, request.timbre, files);
    const compare = shortContexts(base);
    for (const sample of shortContexts(bank)) {
      const reference = compare.find(v => v.id === sample.id);
      if (reference) add("base-" + sample.id, "context", "内置对照 · " + reference.label, reference.text,
        reference.itemIds, reference.pcm);
      add(sample.id, "context", "候选 · " + sample.label, sample.text, sample.itemIds, sample.pcm);
    }
  }
  return units;
}
