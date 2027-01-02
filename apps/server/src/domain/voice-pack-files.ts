// 按站点代次隔离。沿用不会被静态资源路由读取的私有目录，不接受客户端给出的路径。
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { inspectShortPack } from "../../../../scripts/voice-pack-media.ts";
import type { ServerContext } from "../context.ts";
import { newId, sha256Hex } from "../crypto/tokens.ts";
import { AppError } from "../db/lock.ts";

export const VOICE_PACK_MAX_BYTES = 16 * 1024 * 1024;

export type VoicePackDigests = {
  timbre: string;
  contentId: string;
  compatId: string;
  manifestSha256: string;
  gzipSha256: string;
  pcmSha256: string;
};

type StoredMedia = VoicePackDigests & { manifestBytes: number; gzipBytes: number };

function invalid(): never {
  throw new AppError(400, "PACK_INVALID", "请核对这次预览的完整短口令与站点采用依据，重新选择原文件。");
}

export function verifyPack(data: Buffer, expected: VoicePackDigests) {
  if (data.length <= 4 || data.length > VOICE_PACK_MAX_BYTES) invalid();
  const length = data.readUInt32BE();
  if (length < 1 || length > 1024 * 1024 || length + 4 >= data.length) invalid();
  const index = data.subarray(4, 4 + length), gzip = data.subarray(4 + length);
  if (sha256Hex(index) !== expected.manifestSha256 || sha256Hex(gzip) !== expected.gzipSha256) invalid();
  try {
    const actual = inspectShortPack(index, gzip, expected.timbre);
    if (actual.contentId !== expected.contentId || actual.compatId !== expected.compatId ||
        actual.pcmSha256 !== expected.pcmSha256) invalid();
  } catch {
    invalid();
  }
  return { manifestBytes: index.length, gzipBytes: gzip.length };
}

function pathFor(ctx: ServerContext, mediaId: string, create = false) {
  const site = String(ctx.getDb().prepare("SELECT value FROM voice_epochs WHERE key='site'").get()?.value);
  if (!/^[a-f0-9]{32}$/.test(site) || !/^[a-f0-9-]{36}$/.test(mediaId)) throw new Error("未知的声音存储");
  const dir = join(ctx.config.dataDir, "private-voices");
  if (create) mkdirSync(dir, { mode: 0o700, recursive: true });
  if (!lstatSync(dir).isDirectory()) throw new Error("声音存储目录无效");
  return join(dir, site + "-" + mediaId + ".pack");
}

function cleanup(path: string) {
  try {
    rmSync(path, { force: true });
  } catch {
    console.warn("[yangxia-server] 短口令未启用，暂存文件未清理。");
  }
}

export function storePackCopy(ctx: ServerContext, mediaId: string, data: Buffer) {
  const path = pathFor(ctx, mediaId, true);
  const temp = path + "." + newId() + ".tmp";
  try {
    writeFileSync(temp, data, { mode: 0o600, flag: "wx", flush: true });
    renameSync(temp, path);
    return () => cleanup(path);
  } finally {
    cleanup(temp);
  }
}

export function removePackCopy(ctx: ServerContext, mediaId: string) {
  try {
    rmSync(pathFor(ctx, mediaId), { force: true });
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") {
      throw new AppError(503, "PACK_DELETE", "这份短口令已撤回，副本未清理。请稍后重试删除。");
    }
  }
}

export function readStoredPack(ctx: ServerContext, mediaId: string, expected: StoredMedia): Buffer {
  try {
    const file = pathFor(ctx, mediaId);
    if (!lstatSync(file).isFile()) throw new Error();
    const fd = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    try {
      const size = expected.manifestBytes + expected.gzipBytes + 4;
      const stat = fstatSync(fd);
      if (!stat.isFile() || stat.size !== size || size > VOICE_PACK_MAX_BYTES) throw new Error();
      const data = readFileSync(fd);
      if (data.length !== size || verifyPack(data, expected).manifestBytes !== expected.manifestBytes) throw new Error();
      return data;
    } finally {
      closeSync(fd);
    }
  } catch {
    throw new AppError(409, "PACK_STORAGE", "这份短口令的副本未能核实。请管理员核对原文件，停止旧版新开练后重新发布。");
  }
}
