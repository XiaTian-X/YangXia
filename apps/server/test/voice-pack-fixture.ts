// 合成联验专用。仅保留应用受控的提示音，所有人声用程序生成的测试信号替代。
import { readFileSync } from "node:fs";
import { gunzipSync, gzipSync } from "node:zlib";
import { inspectShortPack } from "../../../scripts/voice-pack-media.ts";
import { sourceStatements, type SiteSheet } from "../../../scripts/voice-pack-cli-schema.ts";
import { sha256Hex } from "../src/crypto/tokens.ts";

export function syntheticPack(timbre: "male" | "female" = "male", variation = 0, scope: "self" | "family" = "self") {
  const assets = new URL("../../android/app/src/main/assets/audio/", import.meta.url);
  const index = JSON.parse(readFileSync(new URL("audio_manifest.json", assets), "utf8"));
  const pcm = gunzipSync(readFileSync(new URL("audio_pcm.gz", assets)));
  let n = 0;
  for (const entry of Object.values(index.entries) as { offsetSamples: number; lengthSamples: number; category: string }[]) {
    if (entry.category === "cue") continue;
    const frequency = 240 + (timbre === "male" ? 0 : 60) + n++ * 4 + variation;
    for (let i = 0; i < entry.lengthSamples; i++)
      pcm.writeInt16LE(Math.round(5000 * Math.sin(i * frequency * Math.PI * 2 / 22050)), (entry.offsetSamples + i) * 2);
  }
  const manifest = Buffer.from(JSON.stringify({ ...index, timbre, pcmSha256: sha256Hex(pcm) }));
  const gzip = gzipSync(pcm);
  const info = inspectShortPack(manifest, gzip, timbre);
  const length = Buffer.alloc(4);
  length.writeUInt32BE(manifest.length);
  const sheet: SiteSheet = {
    schema: "yangxia.site-short/1", attestationVersion: "short-site-1", timbre,
    sourceKind: "synthetic", sourceStatement: sourceStatements.synthetic, allRolesReviewed: true,
    sourceRef: "fixture.test-1", permittedUse: scope === "self" ? "site-self" : "site-family", validUntil: "until-revoked",
    contentId: info.contentId, compatId: info.compatId, manifestSha256: info.manifestSha256,
    gzipSha256: info.gzipSha256, pcmSha256: info.pcmSha256,
  };
  return { sheet, body: Buffer.concat([length, manifest, gzip]) };
}
