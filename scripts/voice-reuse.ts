// 历史证据固定在已交叉复核的两份请求和批次清单。不能从当前目录重算一张表给自己放行。
import { batch } from "./voice-reuse-reference.ts";
import { readLocal, readJson, safePath, sha, requireVoice } from "./voice-io.ts";
import { decodeDryWav, previewWav, resampleVoice } from "./voice-pcm.ts";
import { chosenTakes, readDryVoice } from "./voice-delivery.ts";
import { readVoiceRequest, type VoiceRequest } from "./voice-request.ts";
import { candidatePhraseTokens } from "./voice-candidate-schema.ts";

export const localOnly = { source: "synthetic", permittedUse: "local-review", allowPublish: false } as const;
const revision = "voxcpm2-local"; // 只记录本轮制作方的申报，不能赋给旧件。
type Prior = {
  g: string; id: string; text: string; say: string; role: string; file: string; orig: string;
  isNew: boolean; hash: string; sourceHash: string;
};
export type AssemblyInput = {
  request: string; evidence: string; legacy: string; returned: string;
  excluded?: string; splice: string[]; results: string[]; select: string[];
};

function reference(input: AssemblyInput) {
  const src = readVoiceRequest(input.request);
  const { timbre, mode, kind, items } = src.request;
  requireVoice((timbre === "male" || timbre === "female") && src.requestSha256 === batch[timbre] &&
    mode === "full" && kind === "short" && items.length === 76, "仅接受本轮已复核的两份完整短口令任务。");
  const evidence = readLocal(input.evidence);
  requireVoice(sha(evidence) === batch.evidence, "上轮技术核验数据不匹配，请使用原始依据，不能现场重建或补写旧记录。");
  const { flow } = readJson(evidence) as { flow: Record<string, { rows: Prior[] }> };
  const { rows } = flow[timbre];
  requireVoice(rows.length === items.length && rows.every((r, n) => r.g === timbre &&
    r.id === items[n].id && r.text === items[n].text && r.file === items[n].file), "参照任务与核验表对应关系错误。");
  // 还要排除两种音色已经被替换的旧训练干声，包括过去曾使用晨间角色的两种三字词。
  const known = Object.values(flow).flatMap(v => v.rows).map(({ hash, sourceHash }) => ({ hash, sourceHash }));
  if (input.results.length) {
    requireVoice(input.excluded, "补交时须用 --excluded 指定退役旧件的补交查重表。");
    const excluded = readLocal(input.excluded);
    requireVoice(sha(excluded) === batch.excluded, "补交查重表与原核定记录不符。");
    known.push(...readJson(excluded) as typeof known);
  }
  return { src, rows, known };
}

// 新交件仍从原生入口核对同一任务和版本。每一项补录均须显式选择，不能仅凭同名文件替换。
function replacements(input: AssemblyInput, src: ReturnType<typeof readVoiceRequest>, rows: Prior[]) {
  if (!input.results.length) {
    requireVoice(!input.select.length, "指定了选版但没有对应补交清单。");
    return new Map() as ReturnType<typeof chosenTakes>;
  }
  for (const result of input.results) {
    const data = readJson(readLocal(result)) as {requestSha256: string; items: {id: string; take: number; sha256: string}[]};
    requireVoice(data.requestSha256 === src.requestSha256, "补交必须属于这一份完整任务。");
    for (const it of data.items) {
      const prior = rows.find(r => r.id === it.id);
      if (prior?.isNew && it.take === 1) requireVoice(it.sha256 === prior.sourceHash, it.id + " 同号 take 不能替换内容。");
    }
  }
  const chosen = chosenTakes(src, input.results, input.select);
  requireVoice(chosen.size === input.select.length, "每项补录都须用 --select 指明 ID 和 take。");
  for (const [id, choice] of chosen) {
    requireVoice(choice.revision === revision, id + " 已知制作版本不一致，不能降为历史未知。");
    requireVoice(choice.item.status === "ready" && choice.item.file === src.request.items.find(i => i.id === id)?.file,
      id + " 补交未完成或文件名与原任务不符。");
  }
  return chosen;
}
function dependencies(r: VoiceRequest, pos: number) {
  return pos < 27 ? [] : candidatePhraseTokens(r.items[pos].text)!.map(t => "tok:" + t);
}

export function collectAssembly(input: AssemblyInput) {
  const { src, rows, known } = reference(input);
  const { request, requestSha256 } = src;
  const chosen = replacements(input, src, rows);
  const omitted = new Set(input.splice);
  requireVoice(omitted.size === input.splice.length && input.splice.every(id =>
    id.startsWith("phrase:") && rows.some(r => r.id === id) && !chosen.has(id)), "只能明确排除可选整句，不能重复或同时补交。");
  const wavs = new Map<string, Buffer>();
  const entries = request.items.map((item, i) => {
    const row = rows[i], { id } = item;
    const pick = chosen.get(id);
    const origin = pick ? "replacement" as const : row.isNew ? "return" as const : "legacy" as const;
    const old = origin === "legacy";
    const role = !pick ? row.role : request.timbre === "male" ? item.anchor : row.role;
    const base = { id, slot: i + 1, text: item.text, reading: row.say, textSha256: item.textSha256,
      anchor: item.anchor, referenceFile: item.file, tokens: dependencies(request, i) };
    if (omitted.has(id)) return { ...base, origin: "splice" as const, reason: "明确排除整句，保留位置并复听词元拼读" };
    let bytes: Buffer;
    try {
      bytes = pick ? readDryVoice(pick) : readLocal(old ? safePath(input.legacy, row.orig) :
        safePath(input.returned, (i < 27 ? "words/" : "phrases/") + item.file), 4 << 20);
    } catch {
      throw Error(id + " 原件无法核对，请检查文件、链接或补交记录。" + (i < 27 ? "请补齐必需词元。" : "也可明确选用拼读。"));
    }
    const wavSha256 = sha(bytes);
    requireVoice(pick || wavSha256 === row.sourceHash, id + " 原 WAV 摘要不同，请保留原件并单独补交。");
    if (pick) {
      const dry = decodeDryWav(bytes);
      const pcm = sha(previewWav(resampleVoice(dry.pcm, dry.rate, request.outputRate), request.outputRate).subarray(44));
      requireVoice(!known.some(k => k.sourceHash === wavSha256 || k.hash === pcm),
        id + " 与已知原件或转换后的声音相同，不能重标来源、音色或选版。");
      known.push({ hash: pcm, sourceHash: wavSha256 });
    }
    wavs.set(id, bytes);
    return { ...base, origin, role, roleSource: pick ? "补交角色要求，须对照实际制作依据" : "上轮核验明细", file: old ? row.orig : item.file, wavSha256,
      expectedPcm: pick ? null : row.hash, productionJob: old ? null : request.jobId,
      renderer: old ? "VoxCPM 2" : "VoxCPM", revision: old ? null : revision,
      take: old ? null : pick?.item.take ?? 1, history: old ? "原始任务、精确制作版本与选版无据" : "制作方申报",
      roleDifference: role === "M_A_cue" && item.anchor === "M_B_coach" };
  });
  const inventory = { schema: "yangxia.reuse-inventory/1", ...localOnly, timbre: request.timbre,
    referenceJob: request.jobId, requestSha256, evidenceSha256: batch.evidence,
    excludedSha256: input.results.length ? batch.excluded : null, anchorRevision: request.anchorRevision, entries };
  return { request, inventory, wavs };
}
export type Inventory = ReturnType<typeof collectAssembly>["inventory"];
