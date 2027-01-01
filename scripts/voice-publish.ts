#!/usr/bin/env node
// 养夏跟练讲解语音包预检与管理员交互式发布工具（npm run voice:publish -- ...）：
// - 只读预检（免联网）：
//     npm run voice:publish -- --check --pack local/voices/female
//     npm run voice:publish -- --check local/voices/female/t022/official_yxsg/T022-r1_full_50s.wav
// - 本人交互式发布与管理（仅允许真实 TTY 终端，不设免审开关，走标准在线 HTTP/CSRF 鉴权并在退出时自动登出）：
//     npm run voice:publish -- --pack local/voices/female [--script T022-r1] [--server http://127.0.0.1:3000] [--timbre female]
//     npm run voice:publish -- <完整试听稿.wav> [--timbre female] [--server http://127.0.0.1:3000]
//     npm run voice:publish -- status [--server http://127.0.0.1:3000]
//     npm run voice:publish -- set-default <音色> [--server http://127.0.0.1:3000]
//     npm run voice:publish -- <stop|revoke|delete> [releaseId或前缀或序号] [--server http://127.0.0.1:3000]

import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, existsSync, mkdtempSync, openSync, readdirSync, readFileSync, readSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, join, relative, resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import { Writable } from "node:stream";
import { fileURLToPath } from "node:url";
import { tmpdir } from "node:os";
import { readPackTimbre, verifyAndroidOfflinePack } from "./android-voice-pack.ts";
import { DECLARATION } from "../packages/course-core/src/profile.ts";
import { inspectVoiceWavScriptId, validateVoiceWav } from "../apps/server/src/domain/voice-format.ts";
import {
  DEFAULT_TIMBRE,
  getVoiceScript,
  isValidTimbreId,
  type VoiceScriptSpec,
} from "../apps/server/src/domain/voice-scripts.ts";

const ATTESTATION_TEXT =
  "这是我本人的录音。我已不看文字听完，能分清不同级别，听清了「别」和结束提醒。";

export type PlayAudioResult = "completed" | "interrupted" | "unavailable" | boolean;

export interface DiscoveredScriptAudio {
  scriptId: string;
  spec: VoiceScriptSpec;
  filePath: string;
  relPath: string;
  bytes: Buffer;
  sha256: string;
}

export interface PackCheckReport {
  timbre: string;
  scripts: DiscoveredScriptAudio[];
  androidPack?: {
    manifestPath: string;
    voicePack?: string;
    cueCount: number;
    voiceCount: number;
    phraseCount: number;
    pcmBytes: number;
    pcmSha256: string;
  };
}

export interface CliIo {
  readonly isInteractive: boolean;
  log(msg: string): void;
  error(msg: string): void;
  clearScreen(): void;
  ask(prompt: string): Promise<string>;
  askSecret(prompt: string): Promise<string>;
  playAudio(wavPath: string): Promise<PlayAudioResult>;
  fetchFn?: typeof fetch;
}

function sha256Hex(buf: Uint8Array): string {
  return createHash("sha256").update(buf).digest("hex");
}

function defaultServerUrl(): string {
  if (process.env.YANGXIA_SERVER_URL) return process.env.YANGXIA_SERVER_URL;
  const port = Number(process.env.PORT) > 0 ? Number(process.env.PORT) : 3000;
  return `http://127.0.0.1:${port}`;
}

/** 短口令和讲解必须指向同一音色。仅讲解目录才允许用目录名。 */
export function inferPackTimbre(packDir: string, explicitTimbre?: string): string {
  const manifest = join(packDir, "android", "audio_manifest.json");
  const declared = existsSync(manifest) ? readPackTimbre(manifest) : undefined;
  if (explicitTimbre !== undefined && !isValidTimbreId(explicitTimbre)) {
    throw new Error(`非法音色标识「${explicitTimbre}」。`);
  }
  if (declared && explicitTimbre && declared !== explicitTimbre) {
    throw new Error(`讲解音色 ${explicitTimbre} 与安卓短口令音色 ${declared} 不同，请核对音色包。`);
  }
  const name = basename(resolve(packDir)).trim().toLowerCase();
  return declared ?? explicitTimbre ?? (isValidTimbreId(name) ? name : DEFAULT_TIMBRE);
}

function walkWavFiles(rootDir: string): string[] {
  const results: string[] = [];
  const skipDirs = new Set(["raw_48k", "anchors", "previews", "mix", "cues", "relaxation", "android"]);
  function walk(dir: string, depth: number) {
    if (depth > 4) return;
    for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (entry.isDirectory()) {
        if (skipDirs.has(entry.name)) continue;
        walk(join(dir, entry.name), depth + 1);
      } else if (entry.isFile() && entry.name.toLowerCase().endsWith(".wav")) {
        results.push(join(dir, entry.name));
      }
    }
  }
  walk(rootDir, 0);
  return results;
}

function peekWavHeader(wavPath: string, maxBytes = 128): Buffer {
  const fd = openSync(wavPath, "r");
  try {
    const buf = Buffer.alloc(maxBytes);
    const n = readSync(fd, buf, 0, maxBytes, 0);
    return buf.subarray(0, n);
  } finally {
    closeSync(fd);
  }
}

/** 扫描并严格校验单文件或整个本地音色包目录（纯相对路径扫描，不依赖本机绝对路径清单）。 */
export function checkVoiceTarget(opts: {
  packDir?: string;
  wavFile?: string;
  timbre?: string;
  onlyScripts?: string[];
}): PackCheckReport {
  if (Boolean(opts.packDir) === Boolean(opts.wavFile)) {
    throw new Error("请指定 --pack <音色包目录> 或单个 <完整试听稿.wav> 文件（二选一）。");
  }
  const filterSet = opts.onlyScripts?.length ? new Set(opts.onlyScripts) : null;
  if (filterSet) {
    for (const s of filterSet) {
      if (!getVoiceScript(s)) {
        throw new Error(`--script 指定的稿本未在受控稿本表开放：${s}`);
      }
    }
  }

  const byScript = new Map<string, DiscoveredScriptAudio>();

  if (opts.wavFile) {
    const full = resolve(opts.wavFile);
    if (!existsSync(full) || !statSync(full).isFile()) {
      throw new Error(`找不到 WAV 文件：${opts.wavFile}`);
    }
    const bytes = readFileSync(full);
    const scriptId = inspectVoiceWavScriptId(bytes);
    if (!scriptId) {
      throw new Error(`文件不含有效的完整讲解 yxsg 块（需为编排器或规范打包导出的 /00 完整稿）：${opts.wavFile}`);
    }
    if (filterSet && !filterSet.has(scriptId)) {
      throw new Error(`文件稿本（${scriptId}）与 --script 指定值（${[...filterSet].join(",")}）不一致`);
    }
    const spec = validateVoiceWav(bytes, scriptId);
    const timbre = opts.timbre ?? DEFAULT_TIMBRE;
    if (!isValidTimbreId(timbre)) {
      throw new Error(`非法音色标识「${timbre}」：只允许小写字母、数字、下划线与短横线（1–32 位）。`);
    }
    byScript.set(scriptId, {
      scriptId,
      spec,
      filePath: full,
      relPath: basename(full),
      bytes,
      sha256: sha256Hex(bytes),
    });
    return { timbre, scripts: [...byScript.values()] };
  }

  const root = resolve(opts.packDir!);
  if (!existsSync(root) || !statSync(root).isDirectory()) {
    throw new Error(`找不到音色包目录：${opts.packDir}`);
  }
  const timbre = inferPackTimbre(root, opts.timbre);

  for (const wavPath of walkWavFiles(root)) {
    const st = statSync(wavPath);
    if (st.size < 62 || st.size > 30 * 1024 * 1024) continue;
    const head = peekWavHeader(wavPath, 128);
    const scriptId = inspectVoiceWavScriptId(head);
    if (!scriptId) continue; // 跳过 /01..07 分段原件或普通无标签预览 WAV
    if (!getVoiceScript(scriptId)) {
      throw new Error(`发现未在受控稿本表开放的完整讲解 ${scriptId}（${relative(root, wavPath)}），已中止。`);
    }
    if (filterSet && !filterSet.has(scriptId)) continue;
    const bytes = readFileSync(wavPath);
    const spec = validateVoiceWav(bytes, scriptId);
    const digest = sha256Hex(bytes);
    const existing = byScript.get(scriptId);
    if (existing && existing.sha256 !== digest) {
      throw new Error(
        `同一音色包内存在两份内容不同的 ${scriptId} 完整稿：${existing.relPath} 与 ${relative(root, wavPath)}`,
      );
    }
    if (!existing) {
      byScript.set(scriptId, {
        scriptId,
        spec,
        filePath: wavPath,
        relPath: relative(root, wavPath),
        bytes,
        sha256: digest,
      });
    }
  }

  if (filterSet) {
    const missing = [...filterSet].filter((s) => !byScript.has(s));
    if (missing.length) {
      throw new Error(`在音色包目录中未找到 --script 指定的完整讲解稿：${missing.join("、")}`);
    }
  } else if (byScript.size === 0) {
    throw new Error(`在音色包目录中未找到任何带 /00 标记的受控讲解完整稿：${root}`);
  }

  let androidPack: PackCheckReport["androidPack"];
  const androidManifestPath = join(root, "android", "audio_manifest.json");
  const androidPcmPath = join(root, "android", "audio_pcm.gz");
  if (existsSync(androidManifestPath) || existsSync(androidPcmPath)) {
    if (!existsSync(androidManifestPath) || !existsSync(androidPcmPath)) {
      throw new Error("音色包 android/ 目录不完整（需同时包含 audio_manifest.json 与 audio_pcm.gz）");
    }
    androidPack = verifyAndroidOfflinePack(androidManifestPath, androidPcmPath, timbre);
  }

  const scripts = [...byScript.values()].sort((a, b) => a.scriptId.localeCompare(b.scriptId));
  return { timbre, scripts, androidPack };
}

function spawnAudioPlayerOnce(bin: string, args: string[]): Promise<"completed" | "interrupted" | "missing"> {
  return new Promise((resolvePromise) => {
    let settled = false;
    // stdin 置 ignore，避免播放器子进程吞掉终端缓冲的回车或按键
    const child = spawn(bin, args, { stdio: ["ignore", "inherit", "inherit"] });
    child.on("error", () => {
      if (!settled) {
        settled = true;
        resolvePromise("missing");
      }
    });
    child.on("close", (code, signal) => {
      if (settled) return;
      settled = true;
      if (signal === "SIGINT" || code === 130) resolvePromise("interrupted");
      else if (code === 0) resolvePromise("completed");
      else resolvePromise("missing");
    });
  });
}

function createTerminalIo(): CliIo {
  const isInteractive = Boolean(process.stdin.isTTY && process.stdout.isTTY);
  return {
    isInteractive,
    log: (msg) => console.log(msg),
    error: (msg) => console.error(msg),
    clearScreen: () => {
      if (process.stdout.isTTY) process.stdout.write("\x1b[2J\x1b[H");
    },
    async ask(prompt: string): Promise<string> {
      const rl = createInterface({ input: process.stdin, output: process.stdout, terminal: true, historySize: 0 });
      const cancel = new AbortController();
      rl.on("SIGINT", () => rl.close());
      rl.once("close", () => cancel.abort());
      try {
        return (await rl.question(prompt, { signal: cancel.signal })).trim();
      } catch {
        throw new Error("已取消操作。");
      } finally {
        rl.close();
      }
    },
    async askSecret(prompt: string): Promise<string> {
      const silent = new Writable({
        write(_chunk, _encoding, cb) {
          cb();
        },
      });
      const rl = createInterface({ input: process.stdin, output: silent, terminal: true, historySize: 0 });
      const cancel = new AbortController();
      rl.on("SIGINT", () => rl.close());
      rl.once("close", () => cancel.abort());
      process.stdout.write(prompt);
      try {
        const ans = await rl.question("", { signal: cancel.signal });
        process.stdout.write("\n");
        return ans;
      } catch {
        process.stdout.write("\n");
        throw new Error("已取消操作。");
      } finally {
        rl.close();
        silent.destroy();
      }
    },
    async playAudio(wavPath: string): Promise<PlayAudioResult> {
      const players: [string, string[]][] =
        process.platform === "darwin"
          ? [["afplay", [wavPath]]]
          : [
              ["aplay", ["-q", wavPath]],
              ["ffplay", ["-nodisp", "-autoexit", "-loglevel", "quiet", wavPath]],
            ];
      for (const [bin, args] of players) {
        const res = await spawnAudioPlayerOnce(bin, args);
        if (res === "completed" || res === "interrupted") return res;
      }
      return "unavailable";
    },
  };
}

type AdminReleaseItem = {
  id: string;
  scope: "self" | "family";
  status: "active" | "stopped" | "revoked";
  scriptId?: string;
  scriptTitle?: string;
  scopeNote?: string;
  totalSeconds?: number;
  timbre?: string;
  digest?: string;
  mine: boolean;
  updatedAt: string;
  targets: string[];
};

type AdminVoiceState = {
  version: string;
  restored: boolean;
  defaultTimbre?: string;
  options: { id: string; kind: "account" | "managed" | "device"; label: string }[];
  releases: AdminReleaseItem[];
};

type PublishReceipt = { ok: true; releaseId: string; version: string };

function requireReceipt(value: unknown): PublishReceipt {
  if (value && typeof value === "object" && "ok" in value && value.ok === true &&
      "version" in value && typeof value.version === "string" && value.version.trim() &&
      "releaseId" in value && typeof value.releaseId === "string" && value.releaseId.trim()) {
    return { ok: true, version: value.version, releaseId: value.releaseId };
  }
  throw new Error("未收到完整的发布回执。");
}

// 对照、盲听和上传共用预检副本。外部播放器仍可能由本人直接打开原件，因此还要核对原路径。
function assertOriginal(item: DiscoveredScriptAudio) {
  try {
    if (statSync(item.filePath).size === item.bytes.length && readFileSync(item.filePath).equals(item.bytes)) return;
  } catch {
    // 原文件丢失或读不到时也不沿用上次的确认。
  }
  throw new Error(`${item.scriptId} 的本地文件已变化或无法读取，请重新预检和复听后再发布。`);
}

function sameTargets(a: string[], b: string[]) {
  return a.length === b.length && a.every((t) => b.includes(t));
}

class AdminHttpSession {
  readonly baseUrl: string;
  private readonly origin: string;
  private readonly fetchImpl: typeof fetch;
  private cookie = "";
  private sessionId = "";
  private loggedIn = false;

  constructor(serverUrl: string, fetchImpl: typeof fetch = fetch) {
    const u = new URL(serverUrl);
    if (!["http:", "https:"].includes(u.protocol) || u.username || u.password || /[?#]/.test(serverUrl)) {
      throw new Error("请填写养夏站点地址，保留安装目录，不要附带账号、查询参数或页面锚点。");
    }
    this.origin = u.origin;
    this.baseUrl = u.origin + u.pathname.replace(/\/+$/, "");
    this.fetchImpl = (input, init) => fetchImpl(input, { ...init, redirect: "error" });
  }

  isNonLoopbackCleartext(): boolean {
    const u = new URL(this.baseUrl);
    return u.protocol === "http:" && !["127.0.0.1", "localhost", "::1", "[::1]"].includes(u.hostname);
  }

  async checkReachable(): Promise<void> {
    let res: Response;
    try {
      res = await this.fetchImpl(`${this.baseUrl}/api/health`, {
        method: "GET",
        signal: AbortSignal.timeout(3000),
      });
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      throw new Error(
        `无法连接养夏服务端（${this.baseUrl}）：${detail}。请确认服务已启动（默认端口 3000，或用 --server 指定地址）。`,
      );
    }
    if (!res.ok) {
      throw new Error(`养夏服务端健康检查未通过（${this.baseUrl}/api/health 返回 HTTP ${res.status}）。`);
    }
  }

  async login(username: string, password: string): Promise<void> {
    const res = await this.fetchImpl(`${this.baseUrl}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: this.origin },
      body: JSON.stringify({ username, password, kind: "web", deviceName: "养夏声音发布终端" }),
    });
    const body = (await res.json().catch(() => ({}))) as {
      sessionId?: string;
      user?: { role?: string; username?: string };
      message?: string;
      error?: { message?: string };
    };
    if (!res.ok) {
      throw new Error(body.error?.message || body.message || `登录失败（HTTP ${res.status}）`);
    }
    const rawCookies =
      typeof res.headers.getSetCookie === "function"
        ? res.headers.getSetCookie()
        : [res.headers.get("set-cookie") ?? ""];
    const match = rawCookies.map((c) => /(?:^|;\s*)(yx_session=[^;]+)/.exec(c)?.[1]).find(Boolean);
    if (!match || !body.sessionId) {
      throw new Error("服务端未返回有效的网页会话凭据。");
    }
    this.cookie = match;
    this.sessionId = body.sessionId;
    this.loggedIn = true;
    if (body.user?.role !== "admin") throw new Error("该账号不是管理员，无法管理跟练声音。");
  }

  private authHeaders(extra: Record<string, string> = {}): Record<string, string> {
    return {
      Cookie: this.cookie,
      Origin: this.origin,
      "X-YangXia-CSRF": "1",
      "X-YangXia-Session": this.sessionId,
      ...extra,
    };
  }

  async requestJson<T>(method: "GET" | "POST", path: string, jsonBody?: unknown): Promise<T> {
    const headers = this.authHeaders(jsonBody !== undefined ? { "Content-Type": "application/json" } : {});
    const res = await this.fetchImpl(`${this.baseUrl}${path}`, {
      method,
      headers,
      signal: AbortSignal.timeout(15_000),
      body: jsonBody !== undefined ? JSON.stringify(jsonBody) : undefined,
    });
    const data = (await res.json().catch(() => null)) as T & {
      message?: string;
      error?: { message?: string };
    };
    if (!res.ok) {
      throw new Error(data?.error?.message || data?.message || `请求 ${path} 失败（HTTP ${res.status}）`);
    }
    if (!data || typeof data !== "object") throw new Error("未收到完整响应，请重新核对当前讲解。");
    return data;
  }

  get statusHint() {
    return `请在 ${this.baseUrl} 的「当前讲解」中核对，或使用 npm run voice:publish -- status 并指定同一 --server 地址。`;
  }

  async changeAndCheck(
    path: string, body: unknown, check: (state: AdminVoiceState) => boolean,
  ) {
    // 终端只提交一次。即使确认响应丢失，也要分清“已提交”和“当前状态符合”。
    let received = false;
    try {
      const result = await this.requestJson<{ ok: boolean }>("POST", path, body);
      received = result.ok === true;
    } catch {
      // 回读能判定现状，不能证明是由这一次触发的。
    }
    const current = await this.requestJson<AdminVoiceState>("GET", "/api/admin/voices").catch(() => null);
    if (!current || !Array.isArray(current.releases) || !check(current)) {
      throw new Error(`尚未核实操作结果，请不要重复操作。${this.statusHint}`);
    }
    return received ? "已核实" : "未收到操作回执，已核对当前状态";
  }

  async uploadWav(previewId: string, wavBytes: Buffer): Promise<PublishReceipt> {
    for (let attempt = 0; attempt < 3; attempt++) {
      const res = await this.fetchImpl(`${this.baseUrl}/api/admin/voices/publish`, {
        method: "POST",
        headers: this.authHeaders({
          "Content-Type": "audio/wav",
          "Content-Length": String(wavBytes.byteLength),
          "X-YangXia-Preview": previewId,
        }),
        body: new Uint8Array(wavBytes),
        signal: AbortSignal.timeout(90_000),
      });
      if (res.status === 429 && attempt < 2) {
        const waitSec = Math.min(5, Math.max(1, Number(res.headers.get("retry-after") || "2")));
        await new Promise((r) => setTimeout(r, waitSec * 1000));
        continue;
      }
      if (!res.ok) {
        const data = (await res.json().catch(() => ({}))) as { message?: string; error?: { message?: string } };
        throw new Error(data.error?.message || data.message || `上传录音失败（HTTP ${res.status}）`);
      }
      return requireReceipt(await res.json());
    }
    throw new Error("上传未完成。");
  }

  async logout(): Promise<void> {
    if (!this.loggedIn) return;
    this.loggedIn = false;
    try {
      await this.fetchImpl(`${this.baseUrl}/api/auth/logout`, {
        method: "POST",
        headers: this.authHeaders({ "Content-Type": "application/json" }),
        body: "{}",
        signal: AbortSignal.timeout(5000),
      });
    } catch {
      /* ignore network failure during cleanup */
    }
  }
}

interface ParsedArgs {
  command: "check" | "publish" | "status" | "set-default" | "stop" | "revoke" | "delete" | "help";
  packDir?: string;
  wavFile?: string;
  timbre?: string;
  onlyScripts?: string[];
  serverUrl: string;
  targetArg?: string;
}

export function parseCliArgs(argv: string[]): ParsedArgs {
  let command: ParsedArgs["command"] | null = null;
  let packDir: string | undefined;
  let timbre: string | undefined;
  const onlyScripts: string[] = [];
  let serverUrl = defaultServerUrl();
  const positionals: string[] = [];

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--help" || a === "-h" || a === "help") {
      return { command: "help", serverUrl };
    }
    if (a === "--check" || a === "check") {
      command = "check";
    } else if (a === "--pack") {
      packDir = argv[++i];
      if (!packDir) throw new Error("--pack 需要提供目录路径");
    } else if (a === "--timbre") {
      timbre = argv[++i];
      if (!timbre) throw new Error("--timbre 需要提供音色名称（如 female、male）");
    } else if (a === "--script") {
      const raw = argv[++i];
      if (!raw) throw new Error("--script 需要提供稿本编号（如 T022-r1）");
      for (const part of raw.split(",").map((s) => s.trim()).filter(Boolean)) {
        if (!onlyScripts.includes(part)) onlyScripts.push(part);
      }
    } else if (a === "--server") {
      serverUrl = argv[++i];
      if (!serverUrl) throw new Error("--server 需要提供服务地址");
    } else if (a === "--yes" || a === "-y" || a === "--non-interactive" || a === "--force" || a === "--password") {
      throw new Error(`禁止使用免审或明文密码参数（${a}）：跟练声音须由管理员本人在交互终端复听确认。`);
    } else if (a.startsWith("-")) {
      throw new Error(`未知参数：${a}`);
    } else {
      positionals.push(a);
    }
  }

  if (!command) {
    const first = positionals[0];
    if (first === "status") {
      command = "status";
      positionals.shift();
    } else if (first === "set-default") {
      command = "set-default";
      positionals.shift();
    } else if (first === "stop" || first === "revoke" || first === "delete") {
      command = first;
      positionals.shift();
    } else if (first === "publish") {
      command = "publish";
      positionals.shift();
    } else if (packDir || first) {
      command = "publish";
    } else {
      command = "help";
    }
  }

  let wavFile: string | undefined;
  let targetArg: string | undefined;
  if (command === "check" || command === "publish") {
    if (positionals.length > 1) throw new Error(`多余的位置参数：${positionals.slice(1).join(" ")}`);
    wavFile = positionals[0];
  } else if (command === "set-default") {
    targetArg = positionals[0];
    if (!targetArg || positionals.length > 1) {
      throw new Error("set-default 需要且仅接受 1 个音色参数");
    }
  } else if (command === "stop" || command === "revoke" || command === "delete") {
    if (positionals.length > 1) {
      throw new Error(`${command} 至多接受 1 个目标参数（完整 ID、唯一前缀或列表序号；省略时可交互选择）`);
    }
    targetArg = positionals[0];
  }

  return {
    command,
    packDir,
    wavFile,
    timbre,
    onlyScripts: onlyScripts.length ? onlyScripts : undefined,
    serverUrl,
    targetArg,
  };
}

function printUsage(io: CliIo) {
  io.log(`用法：
  1. 离线只读预检（核验 WAV 规范头、各段非静音、末秒留白与安卓 16 提示音/词元/整词包完整性）：
     npm run voice:publish -- --check --pack local/voices/female
     npm run voice:publish -- --check <完整试听稿.wav>

  2. 管理员本人交互式复听并发布（整包、按 --script 单篇或单文件，无需停服，默认连接 http://127.0.0.1:3000）：
     npm run voice:publish -- --pack local/voices/female [--script T022-r1] [--server http://127.0.0.1:3000] [--timbre female]
     npm run voice:publish -- <完整试听稿.wav> [--timbre female] [--server http://127.0.0.1:3000]

  3. 查看与管理服务端已发布讲解及默认音色：
     npm run voice:publish -- status [--server http://127.0.0.1:3000]
     npm run voice:publish -- set-default <音色> [--server http://127.0.0.1:3000]
     npm run voice:publish -- <stop|revoke|delete> [releaseId|唯一前缀|序号] [--server http://127.0.0.1:3000]`);
}

function printCheckReport(io: CliIo, report: PackCheckReport) {
  io.log(`=== 语音包离线预检通过（音色：${report.timbre}） ===`);
  for (const item of report.scripts) {
    io.log(
      `  [讲解] ${item.scriptId}「${item.spec.title}」 ${item.spec.totalSeconds}s (${item.bytes.length} bytes, ${item.spec.sections.length} 段全非静音 + 末秒留白, sha256=${item.sha256.slice(0, 16)}...) <- ${item.relPath}`,
    );
  }
  if (report.androidPack) {
    const a = report.androidPack;
    io.log(
      `  [安卓短口令] voicePack=${a.voicePack ?? "-"} cues=${a.cueCount}（与基线逐字节一致） tokens=${a.voiceCount} phrases=${a.phraseCount} pcm=${a.pcmBytes} bytes (sha256=${a.pcmSha256.slice(0, 16)}...)`,
    );
  }
}

function printAdminStatus(io: CliIo, state: AdminVoiceState) {
  const labelOf = (id: string) => state.options.find((o) => o.id === id)?.label ?? id;
  io.log(`\n当前站点家庭默认音色：${state.defaultTimbre ?? DEFAULT_TIMBRE}`);
  if (state.restored) {
    io.log("提示：站点曾从备份恢复（家庭备份不含录音），请重新选择本机文件并授权发布。");
  }
  if (!state.releases.length) {
    io.log("当前讲解列表：（空）");
    return;
  }
  io.log("当前讲解列表：");
  state.releases.forEach((r, idx) => {
    const statusText = r.status === "active" ? "已发布" : r.status === "stopped" ? "已停止默认" : "已撤回";
    const scopeText =
      !r.mine ? "范围仅发布者可见" : r.scope === "self" ? "仅自己" : `指定成员/设备（${r.targets.map(labelOf).join("、") || "无有效对象"}）`;
    const isDef =
      r.scope === "family" &&
      r.status === "active" &&
      (r.timbre ?? DEFAULT_TIMBRE) === (state.defaultTimbre ?? DEFAULT_TIMBRE);
    io.log(
      `  [${idx + 1}] [${statusText}] id=${r.id} | ${r.scriptId ?? "T022-r1"}「${r.scriptTitle ?? "徒手深蹲"}」${r.totalSeconds ?? 50}s | 音色=${r.timbre ?? "default"}${isDef ? "（默认）" : ""} | ${scopeText} | ${r.mine ? "本人发布" : "其他管理员"} | ${r.updatedAt}${r.mine && r.digest ? " | 录音校验 " + r.digest.slice(0, 16) : ""}`,
    );
  });
}

function isActionAllowedOnRelease(action: "stop" | "revoke" | "delete", r: AdminReleaseItem): string | null {
  if (action === "stop") {
    if (!r.mine) return "只能将本人发布的讲解「停止作为默认」（其他管理员发布的家庭讲解仅可执行「撤回授权」）。";
    if (r.status !== "active") return `该记录当前状态为「${r.status}」，仅已发布（active）的记录可执行 stop。`;
    return null;
  }
  if (action === "revoke") {
    if (r.status === "revoked") return "该记录已处于撤回（revoked）状态。";
    return null;
  }
  if (!r.mine) return "只能由原发布管理员本人删除服务器播放副本。";
  if (r.status !== "revoked") return "请先执行「revoke（撤回授权）」，再执行「delete（删除播放副本）」。";
  return null;
}

function resolveReleaseSelection(releases: AdminReleaseItem[], rawArg: string): AdminReleaseItem {
  const exact = releases.find((r) => r.id === rawArg);
  if (exact) return exact;
  if (/^\d+$/.test(rawArg)) {
    const idx = Number(rawArg);
    if (idx >= 1 && idx <= releases.length) return releases[idx - 1];
  }
  const prefixHits = releases.filter((r) => r.id.startsWith(rawArg));
  if (prefixHits.length === 1) return prefixHits[0];
  if (prefixHits.length > 1) {
    throw new Error(`前缀「${rawArg}」匹配到多条记录（${prefixHits.map((r) => r.id.slice(0, 12)).join("、")}），请提供更长前缀。`);
  }
  throw new Error(`找不到发布记录：${rawArg}`);
}

function normalizePlayOutcome(res: PlayAudioResult): "completed" | "interrupted" | "unavailable" {
  if (res === true || res === "completed") return "completed";
  if (res === "interrupted") return "interrupted";
  return "unavailable";
}

export async function runVoicePublishCli(argv: string[], io: CliIo = createTerminalIo()): Promise<number> {
  const parsed = parseCliArgs(argv);
  if (parsed.command === "help") {
    printUsage(io);
    return 0;
  }

  if (parsed.command === "check") {
    const report = checkVoiceTarget({
      packDir: parsed.packDir,
      wavFile: parsed.wavFile,
      timbre: parsed.timbre,
      onlyScripts: parsed.onlyScripts,
    });
    printCheckReport(io, report);
    return 0;
  }

  if (!io.isInteractive) {
    throw new Error("跟练声音发布与授权变更必须由管理员本人在交互式终端（TTY）亲自操作，拒绝非交互调用。");
  }

  // 若为发布操作，先在本地完整校验所有目标音频，避免登录后才发现文件损坏。
  const report =
    parsed.command === "publish"
      ? checkVoiceTarget({
          packDir: parsed.packDir,
          wavFile: parsed.wavFile,
          timbre: parsed.timbre,
          onlyScripts: parsed.onlyScripts,
        })
      : null;

  io.log(`【声明】${DECLARATION}`);
  const client = new AdminHttpSession(parsed.serverUrl, io.fetchFn ?? fetch);
  if (client.isNonLoopbackCleartext()) {
    io.log("【安全提醒】当前使用明文 HTTP 连接非本机地址，录音可能被网络中的人读取或篡改。请仅在可信家庭网络中使用，优先使用 HTTPS。");
  }
  if (report) {
    printCheckReport(io, report);
  }

  // 先做 3 秒轻量可达性检查，避免端口未开时白输账号密码
  await client.checkReachable();

  let playingSubprocess = false;
  const playGuarded = async (item: DiscoveredScriptAudio): Promise<"completed" | "interrupted" | "unavailable"> => {
    io.log("正在本机播放试听（播放中按 Ctrl+C 可随时停止试听）…");
    assertOriginal(item);
    const dir = mkdtempSync(join(tmpdir(), "yangxia-listen-"));
    try {
      const copy = join(dir, "review.wav");
      writeFileSync(copy, item.bytes, { mode: 0o600, flag: "wx" });
      playingSubprocess = true;
      const res = normalizePlayOutcome(await io.playAudio(copy));
      assertOriginal(item);
      if (res === "completed") io.log("试听播放完毕。");
      return res;
    } finally {
      playingSubprocess = false;
      rmSync(dir, { recursive: true, force: true });
    }
  };

  const onSignal = () => {
    // 试听子进程运行中按 Ctrl+C 仅停止播放器，不直接强退和登出会话
    if (playingSubprocess) return;
    void client.logout().finally(() => process.exit(130));
  };
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);

  try {
    const username = await io.ask(`管理员用户名（服务 ${client.baseUrl}）：`);
    if (!username) throw new Error("用户名不能为空。");
    const password = await io.askSecret("管理员密码（输入不回显）：");
    if (!password) throw new Error("密码不能为空。");
    await client.login(username, password);

    if (parsed.command === "status") {
      const state = await client.requestJson<AdminVoiceState>("GET", "/api/admin/voices");
      printAdminStatus(io, state);
      return 0;
    }

    if (parsed.command === "set-default") {
      const timbre = parsed.targetArg!;
      if (!isValidTimbreId(timbre)) {
        throw new Error(`非法音色标识：${timbre}`);
      }
      const state = await client.requestJson<AdminVoiceState>("GET", "/api/admin/voices");
      printAdminStatus(io, state);
      const confirm = await io.ask(`确认将家庭默认讲解音色切换为「${timbre}」？请输入音色名「${timbre}」确认：`);
      if (confirm !== timbre) throw new Error("已取消。");
      const notice = await client.changeAndCheck("/api/admin/voices/default-timbre", {
        version: state.version,
        timbre,
      }, fresh => fresh.defaultTimbre === timbre);
      io.log(`${notice}，家庭默认讲解音色为「${timbre}」。`);
      return 0;
    }

    if (parsed.command === "stop" || parsed.command === "revoke" || parsed.command === "delete") {
      const state = await client.requestJson<AdminVoiceState>("GET", "/api/admin/voices");
      if (!state.releases.length) {
        throw new Error("当前没有任何讲解记录。");
      }
      let target: AdminReleaseItem;
      if (parsed.targetArg) {
        target = resolveReleaseSelection(state.releases, parsed.targetArg);
      } else {
        printAdminStatus(io, state);
        const pick = await io.ask(`\n请输入要执行 ${parsed.command} 的记录序号或 ID 前缀（输入 [q] 取消）：`);
        if (!pick || pick.toLowerCase() === "q") throw new Error("已取消。");
        target = resolveReleaseSelection(state.releases, pick);
      }
      const forbiddenReason = isActionAllowedOnRelease(parsed.command, target);
      if (forbiddenReason) {
        throw new Error(forbiddenReason);
      }
      const actionTitle =
        parsed.command === "stop" ? "停止作为默认" : parsed.command === "revoke" ? "撤回授权" : "删除播放副本";
      io.log(
        `准备执行「${actionTitle}」：id=${target.id} | ${target.scriptId ?? "T022-r1"}（音色 ${target.timbre ?? "default"}，范围 ${target.scope}）`,
      );
      if (parsed.command === "revoke") {
        io.log("注意：手机收到撤回后会停播并清除这份录音；断网设备可能继续播放至原期限（最长 7 天），另存文件无法收回。");
      }
      const confirm = await io.ask(`请输入「${parsed.command}」确认执行：`);
      if (confirm !== parsed.command) throw new Error("已取消。");
      const notice = await client.changeAndCheck("/api/admin/voices/change", {
        version: state.version,
        id: target.id,
        action: parsed.command,
      }, fresh => {
        if (!fresh.version || fresh.version === state.version) return false;
        const entry = fresh.releases.find(r => r.id === target.id);
        if (parsed.command === "delete" || !target.mine) return !entry;
        return entry?.status === (parsed.command === "stop" ? "stopped" : "revoked");
      });
      io.log(`${notice} · ${actionTitle} · ${target.id}${target.mine ? "" : "（该讲解已从当前列表移除）"}`);
      return 0;
    }

    // 未选范围前不能仅凭录音相同就跳过其他授权对象。同一份讲解可能同时用于本人和家庭。
    const pack = report!;
    const scriptsToPublish = pack.scripts;
    for (const item of scriptsToPublish) {
      io.log(`\n------------------------------------------------------------`);
      io.log(`稿本核对：${item.scriptId} · ${item.spec.title}（共 ${item.spec.totalSeconds} 秒，音色：${pack.timbre}）`);
      io.log(`适用范围：${item.spec.scopeNote}`);
      io.log(`文件来源：${item.filePath}`);
      io.log(`------------------------------------------------------------`);
      for (let i = 0; i < item.spec.sections.length; i++) {
        const s = item.spec.sections[i];
        io.log(`  [${i + 1}/${item.spec.sections.length}] ${s.start}–${s.end}s ${s.label}`);
        io.log(`      原文：${s.original}`);
        io.log(`      口播：${s.script}`);
        io.log(`      核对：${s.focus}`);
      }

      while (true) {
        const ans = (
          await io.ask("\n第一步（对照原文）：输入 [p] 本机播放试听（播放中按 Ctrl+C 仅停止试听），回车进入「不看文字复听」，输入 [q] 取消：")
        ).toLowerCase();
        if (ans === "q") throw new Error("已取消发布。");
        if (ans === "p") {
          const outcome = await playGuarded(item);
          if (outcome === "unavailable") {
            io.log("提示：本机未找到命令行播放器（afplay/aplay/ffplay），请用本地播放器独立听完后再继续。");
          } else if (outcome === "interrupted") {
            io.log("已停止试听。可按回车进入下一步，或输入 [p] 重新试听、[q] 取消。");
          }
          continue;
        }
        if (ans === "") break;
      }

      // 第二步：清屏隐藏台词进行盲听复核（对标网页 VoiceReview「不看文字再听一次」）
      io.clearScreen();
      io.log(`【声明】${DECLARATION}`);
      io.log(`\n=== 不看文字复听核对：${item.scriptId} · ${item.spec.title}（音色：${pack.timbre}） ===`);
      io.log("台词已折叠。请不看文字完整听完一遍，确认能分清级别条件、听清每一处否定词（「别」）和结束提醒，且最后一秒留白。");
      let blindInterrupted = false;
      while (true) {
        const ans = (
          await io.ask("输入 [p] 本机播放完整录音，已不看文字完整听完请直接回车，输入 [q] 取消：")
        ).toLowerCase();
        if (ans === "q") throw new Error("已取消发布。");
        if (ans === "p") {
          const outcome = await playGuarded(item);
          if (outcome === "unavailable") {
            io.log("提示：本机未找到命令行播放器，请用本地播放器闭屏完整听完后再继续。");
          } else if (outcome === "interrupted") {
            blindInterrupted = true;
            io.log("提示：刚才的不看文字试听已中途停止，尚未播到结束提醒与末秒留白。请重新输入 [p] 完整听完（若已在外部播放器完整听完请输入 [e]）。");
          } else {
            blindInterrupted = false;
          }
          continue;
        }
        if (ans === "e") {
          blindInterrupted = false;
          break;
        }
        if (ans === "") {
          if (blindInterrupted) {
            io.log("请勿跳过盲听末尾核对：请输入 [p] 完整播放至结束，或若已在外部播放器不看文字完整听完请输入 [e]：");
            continue;
          }
          break;
        }
      }

      assertOriginal(item);
      io.log(`\n确认声明：「${ATTESTATION_TEXT}」`);
      const typedScript = await io.ask(`若以上属实，请亲自输入稿本编号「${item.scriptId}」确认（其他输入取消）：`);
      if (typedScript !== item.scriptId) {
        throw new Error(`未输入匹配的稿本编号（期望 ${item.scriptId}），已取消发布。`);
      }
    }

    // 第三步：拉取最新站点状态，由管理员本人选定使用范围
    const initialState = await client.requestJson<AdminVoiceState>("GET", "/api/admin/voices");
    const scopeChoice = await io.ask(
      "\n请选择使用范围：\n  1) 仅自己（仅限本人登录账号下已有的本人独立成人档案，不含扫码设备）\n  2) 指定现有成员和设备（family）\n请输入 1 或 2：",
    );
    if (scopeChoice !== "1" && scopeChoice !== "2") throw new Error("未选择有效范围，已取消。");
    const scope: "self" | "family" = scopeChoice === "1" ? "self" : "family";

    // 先检查选定范围是否存在其他管理员占用的同槽位记录
    for (const item of scriptsToPublish) {
      const conflictOther = initialState.releases.find(
        (r) =>
          r.scope === scope &&
          r.status === "active" &&
          (r.scriptId ?? "T022-r1") === item.scriptId &&
          (r.timbre ?? "default") === pack.timbre &&
          !r.mine,
      );
      if (conflictOther) {
        throw new Error(
          `${item.scriptId}（音色 ${pack.timbre}）当前由其他管理员发布激活中，请先核对或撤回原授权后再发布。`,
        );
      }
    }

    let targets: string[] = [];
    let setDefaultTimbre = false;
    if (scope === "family") {
      if (!initialState.options.length) {
        throw new Error("当前站点没有可授权的账号或已绑定设备。");
      }
      io.log("\n可选接收对象（管理员代管权限不自动授予收听权，新增档案与重扫设备不继承）：");
      const kindTitle = {
        account: "账号下已有的本人独立档案",
        managed: "代管成人的本人账号",
        device: "本次扫码绑定的设备",
      } as const;
      initialState.options.forEach((o, idx) => {
        io.log(`  [${idx + 1}] (${kindTitle[o.kind]}) ${o.label}  <${o.id}>`);
      });
      const rawPick = await io.ask("请输入要授权的序号（多个用英文逗号分隔，如 1,2）：");
      const indices = [
        ...new Set(
          rawPick
            .split(",")
            .map((s) => s.trim())
            .filter(Boolean)
            .map((s) => Number(s)),
        ),
      ];
      if (!indices.length || indices.some((n) => !Number.isInteger(n) || n < 1 || n > initialState.options.length)) {
        throw new Error("输入的序号无效，已取消。");
      }
      targets = indices.map((n) => initialState.options[n - 1].id);

      const hasSelfOverride = initialState.releases.some(
        (r) => r.mine && r.scope === "self" && r.status === "active",
      );
      if (hasSelfOverride) {
        io.log(
          "提示：您账号下当前另有「仅自己」范围的激活录音；按「仅自己优先」规则，您本人登录时仍会优先使用「仅自己」版本。",
        );
      }

      const defAns = (
        await io.ask(`是否将「${pack.timbre}」设为站点家庭默认音色（未指定音色的设备默认使用）？[y/N]：`)
      ).toLowerCase();
      setDefaultTimbre = defAns === "y" || defAns === "yes";
    }

    // 对标网页端「普通换声保留原许可」：替换同槽位激活记录时默认 renew=[]，仅管理员显式确认才纳入新增/重联适用档案
    const originalFor = (item: DiscoveredScriptAudio) =>
      initialState.releases.find(
        (r) =>
          r.mine &&
          r.scope === scope &&
          r.status === "active" &&
          (r.scriptId ?? "T022-r1") === item.scriptId &&
          (r.timbre ?? "default") === pack.timbre,
      );
    const replacingMine = scriptsToPublish.filter(originalFor);
    let renewExistingTargets = false;
    if (replacingMine.length > 0) {
      const renewAns = (
        await io.ask(
          `检测到同范围同音色已有已发布记录（${replacingMine.map((s) => s.scriptId).join("、")}）。默认仅更换录音并保留原获准档案许可；是否同时重新授权以纳入所选账号下目前新增或重新关联的适用成人档案？[y/N]：`,
        )
      ).toLowerCase();
      renewExistingTargets = renewAns === "y" || renewAns === "yes";
    }

    const targetLabels =
      scope === "self"
        ? "仅自己"
        : targets.map((id) => initialState.options.find((o) => o.id === id)?.label ?? id).join("、");
    io.log(`\n=== 最终发布核对 ===`);
    io.log(`  音色：${pack.timbre}${setDefaultTimbre ? "（同时设为家庭默认音色）" : ""}`);
    io.log(`  稿本：${scriptsToPublish.map((s) => `${s.scriptId}「${s.spec.title}」`).join("、")}`);
    io.log(`  范围：${targetLabels}`);
    if (scope === "family") {
      for (const item of replacingMine) {
        const original = originalFor(item)!;
        if (sameTargets(original.targets, targets)) continue;
        const labels = (ids: string[]) => ids.map(id => initialState.options.find(o => o.id === id)?.label).join("、") || "无";
        io.log(`  ${item.scriptId} 新授权：${labels(targets.filter(t => !original.targets.includes(t)))}。移出：${labels(original.targets.filter(t => !targets.includes(t)))}。`);
      }
    }
    if (replacingMine.length > 0) {
      io.log(
        `  替换：${renewExistingTargets ? "同时重新授权所选对象下新增/重新关联的适用档案" : "原有对象保留原获准档案许可，新选择的对象将获本次授权"}`,
      );
    }
    io.log("  说明：录音保存在获准手机上离线最多可用 7 天；家庭加密备份不包含录音和授权，请保留好本地原件。");
    const finalConfirm = await io.ask("确认本人已复听并授权在以上范围内发布？请输入「发布」确认：");
    if (finalConfirm !== "发布") throw new Error("已取消发布。");

    // 确认后的第一次预览必须使用本人看过的版本和原发布 ID。后续只能沿用上一笔已核实的回执。
    let expectedVersion = initialState.version;
    for (const [idx, item] of scriptsToPublish.entries()) {
      const prior = originalFor(item);
      const setDefault = setDefaultTimbre && idx === scriptsToPublish.length - 1;
      let sent = false;
      try {
        assertOriginal(item);
        const before = await client.requestJson<AdminVoiceState>("GET", "/api/admin/voices");
        if (before.version !== expectedVersion || targets.some(id =>
          before.options.find(o => o.id === id)?.label !== initialState.options.find(o => o.id === id)?.label
        )) throw new Error("确认期间录音或使用范围有变动，请重新查看当前讲解，核对接收对象后再发布。");
        const renew = renewExistingTargets && prior
          ? scope === "self" ? ["self"] : targets.filter(t => prior.targets.includes(t))
          : [];
        const { previewId } = await client.requestJson<{ previewId: string }>("POST", "/api/admin/voices/preview", {
          approved: true, version: expectedVersion, scope, targets,
          ...(prior ? { releaseId: prior.id, renew } : {}),
          scriptId: item.scriptId, timbre: pack.timbre,
          ...(setDefault ? { setDefaultTimbre: true } : {}),
        });
        if (typeof previewId !== "string" || !previewId.trim()) {
          throw new Error("预览确认不完整，请重新核对后再发布。");
        }
        assertOriginal(item);
        sent = true;
        let receipt: PublishReceipt;
        try {
          receipt = await client.uploadWav(previewId, item.bytes);
        } catch (cause) {
          // 上传可能已成功。仅按同一次提交查凭据，不从“存在相同文件”推断授权已生效。
          try {
            receipt = requireReceipt(await client.requestJson("POST", "/api/admin/voices/receipt", { previewId }));
            io.log("已找回本次发布回执，正在核对当前讲解。");
          } catch {
            throw cause;
          }
        }
        const after = await client.requestJson<AdminVoiceState>("GET", "/api/admin/voices");
        const found = after.releases.find(r => r.id === receipt.releaseId);
        if (receipt.version !== after.version || !found?.mine || found.status !== "active" ||
            (prior && found.id !== prior.id) || found.scope !== scope || found.scriptId !== item.scriptId ||
            found.timbre !== pack.timbre || found.digest !== item.sha256 || !sameTargets(found.targets, targets) ||
            (setDefault && after.defaultTimbre !== pack.timbre)) {
          throw new Error("提交后当前讲解或范围已变动，不能确认本次选择仍然有效。");
        }
        expectedVersion = receipt.version;
        io.log(`  ✓ 已发布并核实 [${idx + 1}/${scriptsToPublish.length}] ${item.scriptId}「${item.spec.title}」 · ${pack.timbre} · ${targetLabels}`);
      } catch (error) {
        io.error(`${item.scriptId} · ${sent ? "已尝试发送，结果待核对，请勿直接重发。" + client.statusHint : "尚未发送。"}`);
        for (const rest of scriptsToPublish.slice(idx + 1)) io.log(`${rest.scriptId} · 尚未发送。`);
        throw error;
      }
    }

    io.log("\n全部讲解已发布完成。获授权手机下次在「今天」联网刷新时会自动按课匹配下载，无需重新发课。");
    return 0;
  } finally {
    process.removeListener("SIGINT", onSignal);
    process.removeListener("SIGTERM", onSignal);
    await client.logout();
  }
}

const isDirectEntry =
  process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));

if (isDirectEntry) {
  runVoicePublishCli(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (err) => {
      console.error(`错误：${err instanceof Error ? err.message : String(err)}`);
      process.exit(1);
    },
  );
}
