// 服务端与 CLI 的无路径校验。只认传入的原始字节，不加载 APK、本机声音包或来源声明。
import { createHash } from "node:crypto";
import { gunzipSync } from "node:zlib";
import {
  checkShortPcm, shortFingerprintInputs, SHORT_COMPAT_ID, MAX_SHORT_MANIFEST, MAX_SHORT_SAMPLES, MAX_SHORT_UPLOAD,
} from "./voice-pack-fingerprint.ts";

const hash = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

export function inspectShortPack(manifest: Buffer, gzip: Buffer, timbre: string) {
  if (!manifest.length || manifest.length > MAX_SHORT_MANIFEST || !gzip.length ||
      gzip.length + manifest.length + 4 > MAX_SHORT_UPLOAD) throw Error("短口令包大小不符");
  let pcm: Buffer;
  try {
    pcm = gunzipSync(gzip, { maxOutputLength: 2 * MAX_SHORT_SAMPLES });
  } catch {
    throw Error("短口令包解压失败，文件损坏或超出帧数上限");
  }
  const c = checkShortPcm(manifest, pcm, timbre);
  const pcmSha256 = hash(pcm);
  if (pcmSha256 !== c.pcmSha256) throw Error("短口令包 PCM 摘要不符");
  const input = shortFingerprintInputs(c, c.pieces.map(p => hash(p.bytes)));
  const compatId = hash(input.compat);
  if (compatId !== SHORT_COMPAT_ID) throw Error("与当前应用的提示音或播放预算不符");
  return { timbre, contentId: hash(input.content), compatId, manifestSha256: hash(manifest), gzipSha256: hash(gzip),
    pcmSha256, phraseCount: c.phraseCount, totalSamples: c.totalSamples, pcmBytes: pcm.length,
    manifestBytes: manifest.length, gzipBytes: gzip.length };
}
