// 离线制作工具。无网络、登录、授权或发布入口，正式本人录音仍走原流程。
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { inspectVoiceCandidate, packVoiceCandidate, type VoiceCandidate } from "./voice-candidate.ts";
import { prepareResult } from "./voice-delivery.ts";
import { pretty, requireVoice, saveNewDirectory, sha } from "./voice-io.ts";
import { createVoiceRequest, readVoiceRequest, requestFiles } from "./voice-request.ts";

const help = `养夏 · 本机语音候选，不上传、不授权
npm run voice:prepare -- request --kind short|explanation --timbre male --anchor-revision male-voxcpm2-v1 --out <任务目录>
  默认只发首批 8 词或 4 段；完整任务加 --full。讲解可指定 --script T022-r1。
npm run voice:prepare -- request --extend <首批request.json> --out <新完整任务目录>
  补全时可复用原首批回件。完整短包可重复指定 --phrase <整句>。
npm run voice:prepare -- result --request <request.json> --dir <本次干声目录> --take 1 --revision <实际模型版本>
  仅按任务中 file 字段收件，写入本次目录的 result.json，不改变原音频。
npm run voice:prepare -- pack --request <request.json> --result <result.json> --out <新候选目录>
  多次交件重复 --result，多版用 --select ID=take。可选 --transcripts <本机识别结果.json>。
npm run voice:prepare -- inspect <候选目录> --offline
  pack 与 inspect 可加 --json。退出码 0 表示已齐可核听，2 为首批或未齐，1 为阻断。均不表示已发布。`;

function show(c: VoiceCandidate, json: boolean, log: (line: string) => void) {
  if (json) log(JSON.stringify(c));
  else {
    log(`仅本机核听 · 合成 · ${c.timbre} · ${c.kind === "short" ? "短口令" : "动作讲解"} · ${c.proofOnly ? "首批试样" : "完整任务"}`);
    log(`本次可听 ${c.readyCount}/${c.requestedCount} · 全套必需 ${c.requiredCount} 项 · ${c.status} · 禁止发布`);
    for (const issue of c.issues) log(`${issue.severity === "error" ? "拦截" : "核对"} ${issue.id} ${issue.message}`);
    for (const u of c.reviewUnits) log(`${u.file}  ${u.label}  ${u.durationMs} 毫秒`);
    log("试听请先逐项对照，再不看文字连听。未听清时按编号重做。" + " 版本 " + c.manifestDigest);
  }
  return c.status === "blocked" ? 1 : c.complete ? 0 : 2;
}

export function runVoicePrepare(argv: string[], log: (s: string) => void = console.log) {
  if (!argv.length || argv[0] === "--help") { log(help); return 0; }
  const [command, ...args] = argv;
  const allowed: Record<string, string[]> = {
    request: ["kind", "timbre", "anchor-revision", "out", "extend", "full", "script", "phrase"],
    result: ["request", "dir", "take", "revision"],
    pack: ["request", "result", "out", "select", "transcripts", "json"],
    inspect: ["json"],
  };
  requireVoice(Object.hasOwn(allowed, command), "请使用 request、result、pack 或 inspect。");
  const dir = command === "inspect" ? args.shift() : null;
  const values = new Map<string, string[]>();
  while (args.length) {
    const option = args.shift()!, name = option.slice(2);
    if (option === "--offline") continue;
    requireVoice(option.startsWith("--") && allowed[command].includes(name), "本操作不支持 " + option);
    const previous = values.get(name) ?? [];
    requireVoice(!previous.length || ["phrase", "result", "select"].includes(name), "参数重复：" + option);
    const val = ["full", "json"].includes(name) ? "true" : args.shift();
    requireVoice(val && val.trim() && !val.startsWith("--"), "缺少参数值：" + option);
    values.set(name, [...previous, val]);
  }
  const get = (name: string) => values.get(name)?.[0];
  const required = (name: string) => {
    const value = get(name);
    requireVoice(value, "缺少参数 --" + name);
    return value;
  };
  if (command === "inspect") {
    requireVoice(dir && !dir.startsWith("--"), "请指定候选目录。");
    return show(inspectVoiceCandidate(dir), values.has("json"), log);
  }
  if (command === "request") {
    const extend = get("extend");
    const from = extend && readVoiceRequest(extend).request;
    if (from) {
      requireVoice(from.mode === "proof" && ["kind", "timbre", "anchor-revision", "script"].every(n => !values.has(n)),
        "补全只接受原首批任务，不能另改类型、稿本、音色或基准。");
    }
    const kind = from ? from.kind : required("kind");
    requireVoice(kind === "short" || kind === "explanation", "类型请选择 short 或 explanation。");
    const req = createVoiceRequest({
      kind, timbre: from ? from.timbre : required("timbre"), anchorRevision: from ? from.anchorRevision : required("anchor-revision"),
      jobId: from ? from.jobId : undefined, full: !!from || values.has("full"), scriptId: get("script"), phrases: values.get("phrase"),
    });
    saveNewDirectory(required("out"), requestFiles(req));
    log(`本机制作单 ${req.jobId} · ${req.timbre} · ${req.items.length} 条 · ${sha(pretty(req))}，核准来源后再交付，不自动发送。`);
    return 0;
  }
  if (command === "result") {
    const take = required("take");
    requireVoice(/^[1-9][0-9]*$/.test(take), "--take 应为正整数。");
    const src = readVoiceRequest(required("request"));
    const out = prepareResult(src, required("dir"), Number(take), required("revision"));
    log(`result.json 已就绪 · 本次 ${out.items.length}/${src.request.items.length} 条。未提交、未上传。`);
    return 0;
  }
  const c = packVoiceCandidate({ request: required("request"), results: values.get("result") ?? [], out: required("out"),
    select: values.get("select"), transcripts: get("transcripts") });
  return show(c, values.has("json"), log);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    process.exitCode = runVoicePrepare(process.argv.slice(2));
  } catch (e) {
    console.error(e instanceof Error && !("code" in e) ? e.message : "无法读取或写入本机文件，请核对路径和目录。");
    process.exitCode = 1;
  }
}
