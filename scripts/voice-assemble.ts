import { createInterface } from "node:readline/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { collectAssembly, type AssemblyInput } from "./voice-reuse.ts";
import { finalizeListening, prepareListening, retireVersion, verifyVersion } from "./voice-assembly-library.ts";
import { requireVoice } from "./voice-io.ts";

const help = `养夏 · 本机短口令复用。仅限两份已核任务，不上传、不改变正式应用。
先核实原件和使用范围。输出使用专用本机库，核听记录请另存库外。
输入参数：--request <完整任务> --evidence <技术核验数据.json> --legacy <旧 wav_44k> --returned <新回件目录>
可选：--splice <phrase:原文> 指定改拼读；同任务补交用 --excluded <补交查重表> --result <result.json> --select <ID=take>，可重复。
  inventory <输入参数>  核对来源与角色，不写文件
  review <输入参数> --library <库> [--previous <前版选用号> --receipt <前版听辨记录>]
  verify --library <库> --lock <选用号> [--receipt <听辨记录>]
  finalize <输入参数> --library <库> --lock <选用号> --receipt <听辨记录> --actor <核定人代号> --basis <来源与用途依据代号>
  retire --library <库> --lock <选用号> --reason version|rights|source [--id <来源ID>]
复听通过并由本人核定后才能定稿。停用 version 限本版，rights 停用本版所用全部文件，source 仅停用指定文件。`;

async function ask(prompt: string) {
  requireVoice(process.stdin.isTTY && process.stdout.isTTY, "需本人在本机终端核定。");
  const io = createInterface({ input: process.stdin, output: process.stdout });
  try { return await io.question(prompt); } finally { io.close(); }
}
export async function runVoiceAssemble(argv: string[]) {
  const [cmd, ...args] = argv;
  if (!cmd || cmd === "--help") return help;
  const shared = ["request", "evidence", "legacy", "returned", "excluded", "splice", "result", "select"];
  const flags: Record<string, string[]> = {
    inventory: shared, review: [...shared, "library", "previous", "receipt"],
    verify: ["library", "lock", "receipt"], retire: ["library", "lock", "reason", "id"],
    finalize: [...shared, "library", "lock", "actor", "basis", "receipt"],
  };
  requireVoice(Object.hasOwn(flags, cmd), help);
  const values = new Map<string, string[]>();
  while (args.length) {
    const flag = args.shift()!, name = flag.slice(2), value = args.shift();
    requireVoice(flag.startsWith("--") && flags[cmd].includes(name) && value && !value.startsWith("--"), "选项或参数有误：" + flag);
    const list = values.get(name) ?? [];
    requireVoice(!list.length || ["select", "result", "splice"].includes(name), "重复选项：" + flag);
    values.set(name, [...list, value]);
  }
  const opt = (key: string) => values.get(key)?.[0];
  const get = (key: string) => {
    const v = opt(key);
    requireVoice(v, "缺少 --" + key);
    return v;
  };
  if (cmd === "verify") return verifyVersion(get("library"), get("lock"), opt("receipt"));
  if (cmd === "retire") {
    const args = [get("library"), get("lock"), get("reason"), opt("id")] as const;
    const target = args[2] === "rights" ? "本版使用的全部原件及依赖版本" : args[2] === "source" ? "该原件及依赖版本" : "本版";
    requireVoice(await ask("停用" + target + "，仅保留历史，输入「停用」继续。 ") === "停用", "未停用。");
    return retireVersion(...args);
  }
  const input: AssemblyInput = { request: get("request"), evidence: get("evidence"), legacy: get("legacy"),
    returned: get("returned"), excluded: opt("excluded"), splice: values.get("splice") ?? [], results: values.get("result") ?? [],
    select: values.get("select") ?? [] };
  if (cmd === "inventory") return collectAssembly(input).inventory;
  if (cmd === "review") {
    const from = opt("previous") || opt("receipt") ? { previous: get("previous"), receipt: get("receipt") } : undefined;
    return prepareListening(get("library"), input, from);
  }
  return finalizeListening(input, { library: get("library"), lock: get("lock"), actor: get("actor"),
    basis: get("basis"), receipt: get("receipt") }, ask);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  runVoiceAssemble(process.argv.slice(2)).then(result =>
    console.log(typeof result === "string" ? result : JSON.stringify(result, null, 2))).catch(error => {
    console.error(error instanceof Error ? error.message : "无法核对本机口令。");
    process.exitCode = 1;
  });
}
