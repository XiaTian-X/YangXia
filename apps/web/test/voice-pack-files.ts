// 仅供临时隔离测试。保留应用的 16 条固定提示音，所有人声槽改为短测试音。
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import { pretty, sha } from "../../../scripts/voice-io.ts";
import { voicePackCommand } from "../../../scripts/voice-pack-cli.ts";
import { sourceStatements, type SiteSheet } from "../../../scripts/voice-pack-cli-schema.ts";

export function siteExample(root: string, name: string,
  options: { pitch?: number; swap?: boolean; extra?: Partial<SiteSheet> } = {}) {
  const source = join(root, name + "-src");
  const approval = join(root, name + ".json");
  const dest = join(root, name);
  mkdirSync(source);
  const assets = new URL("../../android/app/src/main/assets/audio/", import.meta.url);
  type Entry = { offsetSamples: number; lengthSamples: number; category: string };
  const index = JSON.parse(readFileSync(new URL("audio_manifest.json", assets), "utf8"));
  const original = gunzipSync(readFileSync(new URL("audio_pcm.gz", assets)));
  const entries = index.entries as Record<string, Entry>;
  const parts: Buffer[] = [];
  const testTone = Buffer.alloc(4096);
  for (let i = 0; i < testTone.length / 2; i++)
    testTone.writeInt16LE(Math.round(400 * Math.sin((options.pitch ?? 0.12) * i)), i * 2);
  let total = 0;
  entries["phrase:15"] = { category: "phrase", lengthSamples: 0, offsetSamples: 0 };
  const keys = Object.keys(entries);
  for (const key of options.swap ? keys.reverse() : keys) {
    const e = entries[key];
    const bytes = e.category === "cue" ? original.subarray(2 * e.offsetSamples, 2 * (e.offsetSamples + e.lengthSamples)) : testTone;
    parts.push(bytes);
    e.offsetSamples = total;
    e.lengthSamples = bytes.length / 2;
    total += e.lengthSamples;
  }
  const pcm = Buffer.concat(parts);
  writeFileSync(join(source, "audio_manifest.json"), pretty({ ...index, timbre: "female", totalSamples: total,
    totalDurationSec: total / 22050, phraseCount: 1, pcmSha256: sha(pcm) }));
  writeFileSync(join(source, "audio_pcm.gz"), gzipSync(pcm));
  const sheet: SiteSheet = {
    ...JSON.parse(voicePackCommand(["inspect", source])),
    sourceKind: "synthetic", sourceRef: "fixture-1", permittedUse: "site-self",
    sourceStatement: sourceStatements.synthetic, allRolesReviewed: true, validUntil: "until-revoked", ...options.extra,
  };
  writeFileSync(approval, pretty(sheet));
  voicePackCommand(["prepare", source, approval, dest]);
  return { source, approval, dest, sheet };
}
