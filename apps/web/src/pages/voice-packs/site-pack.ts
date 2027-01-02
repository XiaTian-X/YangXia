// 只在本机核对独立站点候选。不沿着清单的路径取件，不把个人包指纹发给服务器。
import { inspectShortPcm, MAX_SHORT_SAMPLES } from "../../../../../scripts/voice-pack-fingerprint.ts";
import { maxIndex, maxPack, maxSheet, onlyLocal, packFiles, readSiteSheet,
  type SiteSheet } from "../../../../../scripts/voice-pack-cli-schema.ts";

export type SitePack = {
  sheet: SiteSheet;
  data: Blob;
  clips: { label: string; start: number; end: number }[];
  samples: Float32Array;
};
const changed = "文件与本站核定单不一致，请用 voice:packs check 复验原目录，再重新选择。";
const rate = 22050;

async function digest(data: ArrayBuffer) {
  const result = await crypto.subtle.digest("SHA-256", data);
  return Array.from(new Uint8Array(result), x => x.toString(16).padStart(2, "0")).join("");
}

async function unpack(gzip: ArrayBuffer, size: number) {
  if (!Number.isSafeInteger(size) || size < 2 || size > MAX_SHORT_SAMPLES * 2) throw Error(changed);
  const stream = new Blob([gzip]).stream().pipeThrough(new DecompressionStream("gzip")).getReader();
  const pcm = new Uint8Array(size);
  let offset = 0;
  try {
    for (;;) {
      const { value, done } = await stream.read();
      if (done) break;
      if (offset + value.length > size) throw Error(changed);
      pcm.set(value, offset);
      offset += value.length;
    }
  } finally { await stream.cancel(); }
  if (offset !== size) throw Error(changed);
  return pcm;
}

type Entry = { category: string; offsetSamples: number; lengthSamples: number };
async function read(media: Map<string, File>): Promise<SitePack> {
  const [index, audio, approval] = packFiles.map(name => media.get(name)!);
  if (index.size > maxIndex || index.size + audio.size + 4 > maxPack || approval.size > maxSheet) {
    throw Error("目录超过站点上限。索引最多 1 MiB，索引和压缩音频连同长度头最多 16 MiB。");
  }
  const raw = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(await approval.arrayBuffer());
  const sheet = readSiteSheet(JSON.parse(raw));
  // 只接受 CLI 输出的核定单。禁止重复键覆盖用途、期限或来源。
  if (JSON.stringify(sheet, null, 2) + "\n" !== raw) throw Error(changed);
  if (!globalThis.crypto?.subtle || typeof DecompressionStream === "undefined") {
    throw Error("请使用支持校验和解压的新版浏览器，通过 HTTPS 或本机地址打开，当前没有上传文件。");
  }
  const manifest = await index.arrayBuffer();
  const m = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(manifest));
  if (await digest(manifest) !== sheet.manifestSha256 || !Number.isSafeInteger(m?.totalSamples)) throw Error(changed);
  const gzip = await audio.arrayBuffer();
  if (await digest(gzip) !== sheet.gzipSha256) throw Error(changed);
  const pcm = await unpack(gzip, m.totalSamples * 2);
  const checked = await inspectShortPcm(new Uint8Array(manifest), pcm, sheet.timbre);
  if (checked.contentId !== sheet.contentId || checked.compatId !== sheet.compatId ||
      checked.pcmSha256 !== sheet.pcmSha256) throw Error(changed);
  const clips = Object.entries(m.entries as Record<string, Entry>).filter(([, e]) => e.category !== "cue")
    .map(([id, e]) => ({ label: id.replace(/^tok:/, "短词 · ").replace(/^phrase:/, "整句 · "),
      start: e.offsetSamples / rate, end: (e.offsetSamples + e.lengthSamples) / rate }));
  const samples = new Float32Array(m.totalSamples);
  const view = new DataView(pcm.buffer);
  for (let i = 0; i < samples.length; ++i) samples[i] = view.getInt16(i * 2, true) / 32768;
  const prefix = new DataView(new ArrayBuffer(4));
  prefix.setUint32(0, manifest.byteLength);
  return { sheet, clips, samples, data: new Blob([prefix.buffer, manifest, gzip]) };
}

export async function readSiteFolder(files: File[]): Promise<SitePack> {
  const media = new Map<string, File>();
  let root = "";
  for (const file of files) {
    const [dir, name, sub] = file.webkitRelativePath.split("/");
    if (!dir || dir === "." || dir === ".." || dir.includes("\\") || (root && root !== dir) ||
        sub !== undefined || file.name !== name || !packFiles.some(f => f === name) || media.has(name)) throw Error(onlyLocal);
    root = dir;
    media.set(name, file);
  }
  if (media.size !== packFiles.length) throw Error(onlyLocal);
  try { return await read(media); }
  catch (e) { throw e instanceof Error && e.name === "Error" ? e : Error(changed); }
}
