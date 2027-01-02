import { linkSync, lstatSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { canonicalVoiceJson } from "./voice-candidate-schema.ts";
import { checkVoiceOutput, pretty, readJson, readLocal, requireVoice, safePath, sha } from "./voice-io.ts";
import { isCode, proofOf, readVoiceRequest } from "./voice-request.ts";

const maxInput = 4 * 1024 * 1024;
type Source = ReturnType<typeof readVoiceRequest>;
type Item = {
  id: string; textSha256: string; take: number;
} & ({ status: "ready"; file: string; sha256: string } | { status: "retry"; reason: string });
type Delivery = {
  schema: "yangxia.voice-result/1"; jobId: string; requestSha256: string;
  source: "synthetic"; timbre: string; anchorRevision: string;
  renderer: { engine: "VoxCPM"; revision: string };
  items: Item[];
};
type Choice = { item: Item; dir: string; revision: string };
const digest = (value: unknown) => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
const validTake = (value: number) => Number.isSafeInteger(value) && value > 0;
function exactKeys(obj: object, names: string) {
  requireVoice(obj && typeof obj === "object" && canonicalVoiceJson(Object.keys(obj).sort()) === canonicalVoiceJson(names.split(" ").sort()),
    "回件字段缺失或多余，请按任务返回，不能夹带授权或已听标记。");
}
function header({ request: r, requestSha256 }: Source, revision: string): Omit<Delivery, "items"> {
  return {
    schema: "yangxia.voice-result/1", jobId: r.jobId, requestSha256, source: r.source,
    timbre: r.timbre, anchorRevision: r.anchorRevision, renderer: { engine: "VoxCPM", revision },
  };
}

/** 制作方文件夹内的音频只读。每次在新 take 文件夹原子交付一份回件清单。 */
export function prepareResult(src: Source, dir: string, take: number, revision: string) {
  requireVoice(validTake(take) && isCode(revision), "请提供正整数 --take 和实际 --revision。");
  checkVoiceOutput(dir);
  const out = safePath(dir, "result.json");
  requireVoice(!lstatSync(out, { throwIfNoEntry: false }), "result.json 已存在，请用新 take 目录。");
  const items: Item[] = [];
  for (const { id, file, textSha256 } of src.request.items) {
    const input = safePath(dir, file);
    if (!lstatSync(input, { throwIfNoEntry: false })) continue;
    items.push({ id, textSha256, file, take, status: "ready", sha256: sha(readLocal(input, maxInput)) });
  }
  requireVoice(items.length, "没有找到任务指定的干声文件。");
  const result = { ...header(src, revision), items };
  const tmp = mkdtempSync(join(dir, ".result-"));
  try {
    const staging = join(tmp, "result.json");
    writeFileSync(staging, pretty(result), { flag: "wx", mode: 0o600 });
    linkSync(staging, out);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
  return result;
}

export function chosenTakes(src: Source, results: string[], select: string[]) {
  requireVoice(results.length && results.length <= 64, "至少需要一份回件清单，单次最多 64 份。");
  const proof = proofOf(src.request);
  const choices = new Map<string, Map<number, Choice>>();
  let revision = "";
  for (const path of results) {
    const dir = dirname(resolve(path));
    requireVoice(lstatSync(dir).isDirectory(), "回件目录不能为链接。");
    const data = readJson(readLocal(path)) as Delivery;
    requireVoice(data?.renderer?.engine === "VoxCPM" && isCode(data.renderer.revision) &&
      Array.isArray(data.items) && data.items.length > 0, "请提供 VoxCPM 的实际版本和回件。");
    const { items, ...meta } = data;
    const subset = src.request.mode === "full" && data.requestSha256 === sha(pretty(proof));
    const original = subset ? { request: proof, requestSha256: data.requestSha256 } : src;
    requireVoice(canonicalVoiceJson(header(original, data.renderer.revision)) === canonicalVoiceJson(meta),
      "回件任务号、原件摘要、来源、音色或版本不一致。");
    requireVoice(!revision || revision === data.renderer.revision, "不能混用不同制作版本。");
    revision = data.renderer.revision;
    const ids = new Set<string>();
    for (const item of items) {
      const spec = original.request.items.find(v => v.id === item?.id);
      requireVoice(spec && spec.textSha256 === item.textSha256 && validTake(item.take), "回件编号、原稿或 take 不匹配。");
      requireVoice(!ids.has(spec.id), "同一回件中存在重复 ID：" + spec.id);
      ids.add(spec.id);
      if (item.status === "ready") {
        exactKeys(item, "id textSha256 take status file sha256");
        requireVoice(typeof item.file === "string" && /\.wav$/i.test(item.file) && digest(item.sha256), spec.id + " 文件或摘要无效。");
        safePath(dir, item.file);
      } else {
        exactKeys(item, "id textSha256 take status reason");
        requireVoice(item.status === "retry" && isCode(item.reason), "请提供返工原因代号。");
      }
      const versions = choices.get(spec.id) ?? new Map<number, Choice>();
      const old = versions.get(item.take);
      requireVoice(!old || canonicalVoiceJson(old.item) === canonicalVoiceJson(item), spec.id + " 同号 take 存在不同内容。");
      versions.set(item.take, { dir, revision, item });
      choices.set(spec.id, versions);
    }
  }
  const picks = new Map<string, number>();
  for (const arg of select) {
    const [, id, take] = /^(.*)=([1-9][0-9]*)$/.exec(arg) ?? [];
    requireVoice(id && choices.get(id)?.has(Number(take)) && !picks.has(id), "选择的 ID 或 take 不存在或重复：" + arg);
    picks.set(id, Number(take));
  }
  const chosen = new Map<string, Choice>();
  for (const [id, versions] of choices) {
    requireVoice(versions.size === 1 || picks.has(id), id + " 有多个版本，请用 --select " + id + "=<take> 明确选择。");
    chosen.set(id, versions.get(picks.get(id) ?? versions.keys().next().value!)!);
  }
  return chosen;
}

export function readDryVoice({ item, dir }: Choice) {
  requireVoice(item.status === "ready", "该条目须返工。");
  const bytes = readLocal(safePath(dir, item.file), maxInput);
  requireVoice(sha(bytes) === item.sha256, "WAV 摘要不同，请重新核对原件。");
  return bytes;
}
