// 验收多稿本 × 多音色语音目录、021 数据库迁移、新旧客户端协议兼容、跨稿本防借用及 CLI 交互式整包发布闭环。
import { DatabaseSync } from "node:sqlite";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ASSESS_FORMAT } from "@yangxia/course-core";
import { buildPlayerPlan } from "@yangxia/course-core/player";
import { MIGRATIONS } from "../../apps/server/src/db/schema.ts";
import { runMigrations } from "../../apps/server/src/db/database.ts";
import { sha256Hex } from "../../apps/server/src/crypto/tokens.ts";
import {
  defineVoiceScript,
  registerTestVoiceScript,
  T022_R1_SPEC,
  VOICE_SAMPLE_RATE,
  type VoiceScriptSpec,
} from "../../apps/server/src/domain/voice-scripts.ts";
import { validateVoiceWav } from "../../apps/server/src/domain/voice-format.ts";
import {
  createTestServer,
  makeA18HomeProfile,
  TEST_SETUP_CODE,
  type TestServerHandle,
} from "../../apps/server/test/helpers.ts";
import { checkVoiceTarget, parseCliArgs, runVoicePublishCli, type CliIo, type PlayAudioResult } from "../voice-publish.ts";

function makeValidWavForSpec(spec: VoiceScriptSpec, seedFreq = 220): Buffer {
  const buf = Buffer.alloc(spec.wavBytes);
  const tagLen = Buffer.byteLength(spec.yxsgTag, "ascii");
  const pad = tagLen % 2;
  const dataHeaderOff = 44 + tagLen + pad;
  buf.write("RIFF", 0);
  buf.writeUInt32LE(buf.length - 8, 4);
  buf.write("WAVEfmt ", 8);
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(VOICE_SAMPLE_RATE, 24);
  buf.writeUInt32LE(VOICE_SAMPLE_RATE * 2, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write("yxsg", 36);
  buf.writeUInt32LE(tagLen, 40);
  buf.write(spec.yxsgTag, 44, "ascii");
  buf.write("data", dataHeaderOff);
  buf.writeUInt32LE(spec.pcmBytes, dataHeaderOff + 4);
  for (let i = 0; i < spec.sections.length; i++) {
    const s = spec.sections[i];
    const sampleIdx = s.start * VOICE_SAMPLE_RATE + 100;
    for (let k = 0; k < 500; k++) {
      const val = Math.round(Math.sin((2 * Math.PI * (seedFreq + i * 35) * k) / VOICE_SAMPLE_RATE) * 4000);
      buf.writeInt16LE(val, spec.pcmOffset + (sampleIdx + k) * 2);
    }
  }
  validateVoiceWav(buf, spec.scriptId);
  return buf;
}

describe("多稿本 × 多音色目录与交互式 CLI 发布闭环", () => {
  let srv: TestServerHandle | undefined;
  let tempDirs: string[] = [];
  let cleanups: (() => void)[] = [];

  afterEach(() => {
    for (const fn of cleanups.splice(0).reverse()) fn();
    srv?.cleanup();
    srv = undefined;
    for (const d of tempDirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });

  function mkTemp(): string {
    const d = mkdtempSync(join(tmpdir(), "yx-voice-pub-"));
    tempDirs.push(d);
    return d;
  }

  function shortPack(dir: string) {
    const base = "apps/android/app/src/main/assets/audio";
    mkdirSync(dir, { recursive: true });
    const raw = JSON.parse(readFileSync(join(base, "audio_manifest.json"), "utf8"));
    writeFileSync(join(dir, "audio_manifest.json"), JSON.stringify({ ...raw, timbre: "test-male" }));
    copyFileSync(join(base, "audio_pcm.gz"), join(dir, "audio_pcm.gz"));
  }

  function offline() {
    const logs: string[] = [];
    const forbidden = async (): Promise<never> => { throw new Error("离线核对不应登录、联网或启动播放器"); };
    const io: CliIo = {
      isInteractive: false, clearScreen() {}, log: m => logs.push(m), error: m => logs.push(m),
      ask: forbidden, askSecret: forbidden, playAudio: forbidden, fetchFn: forbidden,
    };
    return { logs, io };
  }

  it("短口令可单独从包根或 android/ 检查，未开放发布时不发登录请求", async () => {
    const dir = mkTemp(), android = join(dir, "android");
    shortPack(android);
    for (const target of [dir, android]) {
      const { logs, io } = offline();
      expect(await runVoicePublishCli(["--check", "--pack", target], io)).toBe(0);
      expect(logs.join(" ")).toMatch(/test-male.*cues=16.*tokens=27.*本机调试.*不能在线更新/);
      expect(logs.join(" ")).not.toMatch(/未找到.*讲解|已发布/);
    }
    const { io } = offline();
    await expect(runVoicePublishCli(["--pack", dir], { ...io, isInteractive: true })).rejects.toThrow(/只有短口令/);
    expect(() => parseCliArgs(["--pack", dir, "--kind", "short"])).toThrow(/不能在线发布/);
    expect(() => parseCliArgs(["--check", "--pack", dir, "--script", ","])).toThrow(/稿本编号/);
    expect(() => parseCliArgs(["--pack", dir, "--server", "--check"])).toThrow(/--server/);
    expect(() => checkVoiceTarget({ packDir: dir, timbre: "test" })).toThrow(/音色/);
    expect(() => checkVoiceTarget({ packDir: dir, onlyScripts: ["T022-r1"] })).toThrow(/未找到/);
    expect(() => checkVoiceTarget({ packDir: dir, kind: "short", onlyScripts: ["T022-r1"] })).toThrow(/--script/);
  });

  it("旧讲解按原规则通过，音质疑点只合并提示，不改文件、不从其他级别单独播放", async () => {
    const file = join(mkTemp(), "personal.wav");
    const spec = T022_R1_SPEC;
    const original = makeValidWavForSpec(spec);
    original.fill(0, spec.pcmOffset);
    for (const [i, section] of spec.sections.entries()) {
      const offset = spec.pcmOffset + section.start * VOICE_SAMPLE_RATE * 2;
      if (i === 4) {
        original.writeInt16LE(3200, offset + 100); // 旧能量检查可过，新规则提醒只有点击声
        continue;
      }
      const start = offset + (i < 2 ? VOICE_SAMPLE_RATE : 1000);
      original.fill(8, start, start + 6000);
      if (i === 2) for (let n = 0; n < 3; n++) original.writeInt16LE(32767, start + n * 2);
    }
    writeFileSync(file, original);
    const { logs, io } = offline();
    expect(await runVoicePublishCli(["--check", file], io)).toBe(0);
    expect(logs.join(" ")).toContain("本机格式预检通过");
    const hints = logs.filter(line => line.includes("[建议复听]"));
    expect(hints).toHaveLength(1);
    expect(hints[0]).toContain("第 1、2 段起声偏晚");
    expect(hints[0]).toContain("第 2 段请从第 1 段起连听");
    expect(hints[0]).toContain("第 3 段可能削波");
    expect(hints[0]).toContain("第 5 段连续发声过短");
    expect(logs.join(" ")).not.toMatch(/本人确认|已听完|口播通过/);
    expect(readFileSync(file).equals(original)).toBe(true);
    original.writeInt16LE(1, original.length - 2);
    writeFileSync(file, original);
    logs.length = 0;
    expect(await runVoicePublishCli(["--check", file], io)).toBe(1);
    expect(logs.join(" ")).toContain("最后一秒应当留白");
    expect(logs.join(" ")).not.toContain("[建议复听]");
  });

  it("只核讲解也沿用同包完整音色，不因口令缺件或显式选择退回目录名", async () => {
    const dir = join(mkTemp(), "renamed"), android = join(dir, "android");
    const manifest = join(android, "audio_manifest.json"), pcm = join(android, "audio_pcm.gz");
    mkdirSync(dir);
    const wav = join(dir, "recording.wav");
    writeFileSync(wav, makeValidWavForSpec(T022_R1_SPEC));
    const target = { packDir: dir, kind: "explanation" } as const;
    expect(checkVoiceTarget(target).timbre).toBe("renamed");
    expect(checkVoiceTarget({ wavFile: wav }).timbre).toBe("default");
    shortPack(android);
    expect(checkVoiceTarget({ packDir: dir }).timbre).toBe("test-male");
    expect(checkVoiceTarget(target).timbre).toBe("test-male");
    writeFileSync(pcm, "损坏");
    expect(checkVoiceTarget(target).timbre).toBe("test-male");
    expect(() => checkVoiceTarget({ ...target, timbre: "renamed" })).toThrow(/音色.*不同/);
    const { logs, io } = offline();
    const args = ["--pack", dir, "--kind", "explanation"];
    expect(await runVoicePublishCli(["--check", ...args], io)).toBe(0);
    expect(logs.join(" ")).toContain("音色：test-male");
    expect(logs.join(" ")).not.toContain("[安卓短口令]");
    writeFileSync(manifest, JSON.stringify({ voicePack: "male-legacy-v1" }));
    expect(checkVoiceTarget(target).timbre).toBe("male");
    for (const bad of ["{}", "{", '{"timbre":"null"}', null]) {
      if (bad === null) rmSync(manifest);
      else writeFileSync(manifest, bad);
      expect(() => checkVoiceTarget(target)).toThrow(/--timbre/);
      expect(checkVoiceTarget({ ...target, timbre: "male" }).timbre).toBe("male");
    }
    await expect(runVoicePublishCli(args, { ...io, isInteractive: true })).rejects.toThrow(/--timbre/);
  });

  it("混合包分项报告，缺件只挡相应项，不串用成功状态", async () => {
    const dir = mkTemp(), android = join(dir, "android"), file = join(dir, "demo.wav");
    const original = makeValidWavForSpec(T022_R1_SPEC);
    writeFileSync(file, original);
    expect(checkVoiceTarget({ packDir: dir }).scripts).toHaveLength(1);
    shortPack(android);
    const { io, logs } = offline();
    const args = ["--check", "--pack", dir];
    expect(await runVoicePublishCli(args, io)).toBe(0);
    expect(logs.join(" ")).toMatch(/尚未上传.*讲解.*安卓短口令/);
    rmSync(join(android, "audio_pcm.gz"));
    logs.length = 0;
    expect(await runVoicePublishCli(args, io)).toBe(1);
    expect(logs.join(" ")).toMatch(/未通过.*T022-r1.*补齐.*audio_pcm/);
    expect(await runVoicePublishCli([...args, "--kind", "explanation"], io)).toBe(0);
    await expect(runVoicePublishCli(["--pack", dir], { ...io, isInteractive: true })).rejects.toThrow(/--kind explanation/);
    shortPack(android);
    const other = join(dir, "second.wav");
    writeFileSync(other, makeValidWavForSpec(T022_R1_SPEC, 440));
    logs.length = 0;
    expect(await runVoicePublishCli(args, io)).toBe(1);
    expect(logs.join(" ")).toMatch(/tokens=27.*两份内容不同/);
    expect(await runVoicePublishCli([...args, "--kind", "short"], io)).toBe(0);
    rmSync(other);
    expect(readFileSync(file).equals(original)).toBe(true);
    writeFileSync(file, "试样");
    expect(() => checkVoiceTarget({ packDir: dir })).toThrow(/未找到带 .*00/);
    rmSync(android, { recursive: true, force: true });
    const elsewhere = mkTemp();
    shortPack(elsewhere);
    symlinkSync(elsewhere, android, "dir");
    expect(() => checkVoiceTarget({ packDir: dir })).toThrow(/链接/);
  });

  it.each([
    ["MASTER_MANIFEST.json", { pack: "YangXia Male Official Voice Pack (VoxCPM 2)" }],
    ["candidate.json", { schema: "yangxia.voice-candidate/1", kind: "explanation", allowPublish: false }],
  ])("只允许本机核对 %s，旧入口的选包、只选讲解和直接选稿均不收合成音", async (name, metadata) => {
    const dir = mkTemp(), folder = join(dir, "t022", "official_yxsg"), file = join(folder, "demo.wav");
    mkdirSync(folder, { recursive: true });
    writeFileSync(file, makeValidWavForSpec(T022_R1_SPEC));
    writeFileSync(join(dir, name), JSON.stringify(metadata));
    const { io, logs } = offline();
    expect(await runVoicePublishCli(["--check", file], io)).toBe(0);
    expect(logs.join(" ")).toContain("不能按本人录音发布");
    for (const args of [[file], ["--pack", dir], ["--pack", dir, "--kind", "explanation"]]) {
      await expect(runVoicePublishCli(args, { ...io, isInteractive: true })).rejects.toThrow(/不能按本人录音发布/);
    }
    expect(logs.join(" ")).not.toContain("这是我本人的录音");
    const nested = join(dir, "other");
    mkdirSync(nested);
    copyFileSync(file, join(nested, "synthetic-male.wav"));
    // 其他目录不继承无关父级的清单；文件名也不能证明录音的真实来源。
    expect(checkVoiceTarget({ packDir: nested }).sourceWarning).toBeUndefined();
  });

  it("内容一致的副本也要核来源，小样目录不因扫描顺序进入旧发布路径", async () => {
    const dir = mkTemp(), item = join(dir, "a.wav"), proof = join(dir, "z-proof");
    writeFileSync(item, makeValidWavForSpec(T022_R1_SPEC));
    mkdirSync(proof);
    copyFileSync(item, join(proof, "b.wav"));
    expect(checkVoiceTarget({ packDir: dir }).scripts).toHaveLength(1);
    writeFileSync(join(proof, "candidate.json"), JSON.stringify({ proofOnly: true, allowPublish: false }));
    const { io } = offline();
    await expect(runVoicePublishCli(["--pack", dir], { ...io, isInteractive: true })).rejects.toThrow(/本机候选/);
    expect(checkVoiceTarget({ wavFile: item }).sourceWarning).toBeUndefined();
  });

  it("复用短口令的核听目录、单独选中的试听子目录和其中的 WAV 均指回本机听辨页", async () => {
    const root = mkTemp(), review = join(root, "review"), file = join(review, "u001.wav");
    mkdirSync(review);
    const { io, logs } = offline();
    writeFileSync(join(root, "assembly.json"), JSON.stringify({ schema: "yangxia.voice-assembly/1" }));
    expect(await runVoicePublishCli(["--check", "--pack", root], io)).toBe(1);
    expect(logs.join(" ")).toMatch(/没有可发布的本人讲解.*听辨\.html/);
    expect(logs.join(" ")).not.toContain("voice:prepare");
    writeFileSync(file, makeValidWavForSpec(T022_R1_SPEC));
    for (const name of ["assembly.json", "selection.lock.json", "inventory.json", "听辨.html", "review/MASTER_MANIFEST.json"]) {
      const marker = join(root, name);
      writeFileSync(marker, name.startsWith("review/") ?
        JSON.stringify({ schema: "yangxia.voice-assembly/1", source: "synthetic", allowPublish: false }) : "{");
      for (const args of [[file], ["--pack", review], ["--pack", review, "--kind", "explanation"], ["--pack", root]]) {
        await expect(runVoicePublishCli(args, { ...io, isInteractive: true })).rejects.toThrow(/本机复听.*不能按本人录音发布.*听辨\.html/);
      }
      rmSync(marker);
    }
    expect(checkVoiceTarget({ wavFile: file }).sourceWarning).toBeUndefined();
  });

  it("复用短口令的定稿只核离线格式，预检结果不建议上机使用或改选讲解发布", async () => {
    const root = mkTemp(), android = join(root, "android");
    shortPack(android);
    writeFileSync(join(root, "assembly.json"), JSON.stringify({ source: "synthetic", allowPublish: false }));
    for (const target of [root, android]) {
      const { io, logs } = offline();
      expect(await runVoicePublishCli(["--check", "--pack", target, "--kind", "short"], io)).toBe(0);
      expect(logs.join(" ")).toMatch(/tokens=27.*不能按本人录音发布.*听辨\.html/);
      expect(logs.join(" ")).not.toMatch(/可供本机调试/);
      await expect(runVoicePublishCli(["--pack", target], { ...io, isInteractive: true })).rejects.toThrow(/听辨\.html/);
    }
  });

  it.each(["原件变化", "出现合成清单", "出现复用清单", "确认期间撤回", "确认期间移出成员", "预览缺编号", "丢失回执", "回执无法核对", "发布后他端修改", "正常换声"])(
    "%s 时仅使用复听过的录音与确认时的版本，不沿用其他操作的结果",
    async (scenario) => {
      const file = join(mkTemp(), "test.wav");
      const original = makeValidWavForSpec(T022_R1_SPEC);
      writeFileSync(file, original);
      const targets = ["member-A", "member-B"];
      const options = targets.map(id => ({ id, kind: "account", label: id }));
      const release = { status: "active", mine: true, id: "old", scope: "family", timbre: "default", scriptId: "T022-r1", targets };
      const answers = ["tester", "p", "", "p", "", "T022-r1", "2", "1,2", "n", "n", "发布"];
      let submitted = false;
      let previews = 0, uploads = 0, queries = 0;
      const logs: string[] = [];
      const played: string[] = [];
      const io: CliIo = {
        isInteractive: true, clearScreen() {}, log: m => logs.push(m), error: m => logs.push(m),
        askSecret: async () => "synthetic",
        async ask(prompt) {
          const answer = answers.shift();
          if (answer === undefined) throw new Error(prompt);
          if (answer === "发布") {
            submitted = true;
            if (scenario === "出现合成清单") writeFileSync(join(file, "..", "candidate.json"), '{"sourceKind":"synthetic"}');
            if (scenario === "出现复用清单") writeFileSync(join(file, "..", "assembly.json"), '{"allowPublish":true}');
          }
          return answer;
        },
        async playAudio(path) {
          played.push(path);
          expect(path).not.toBe(file);
          if (scenario === "原件变化") writeFileSync(file, makeValidWavForSpec(T022_R1_SPEC, 440));
          expect(readFileSync(path).equals(original)).toBe(true);
          return "completed";
        },
        async fetchFn(input, init) {
          const path = new URL(String(input)).pathname;
          expect(path.startsWith("/family/api/")).toBe(true);
          expect(init?.redirect).toBe("error");
          const receipt = { ok: true, version: "v2", releaseId: "old" };
          if (path.endsWith("/login")) return Response.json({ sessionId: "test", user: { role: "admin" } },
            { headers: { "set-cookie": "yx_session=test" } });
          if (path.endsWith("/health") || path.endsWith("/logout")) return Response.json({});
          if (path.endsWith("/voices")) {
            if (submitted && scenario === "确认期间撤回") {
              return Response.json({ version: "concurrent", options, releases: [{ ...release, status: "revoked" }] });
            }
            if (submitted && scenario === "确认期间移出成员") {
              return Response.json({ version: "concurrent", options, releases: [{ ...release, targets: targets.slice(0, 1) }] });
            }
            const version = uploads ? (scenario === "发布后他端修改" ? "another" : "v2") : "v1";
            return Response.json({ version, options, releases: [{ ...release, digest: sha256Hex(original) }] });
          }
          if (path.endsWith("/preview")) {
            previews++;
            expect(JSON.parse(String(init?.body))).toMatchObject({ version: "v1", releaseId: "old", renew: [], targets });
            if (scenario === "预览缺编号") return Response.json({});
            return Response.json({ previewId: "my-preview" });
          }
          if (path.endsWith("/publish")) {
            uploads++;
            expect(Buffer.from(init?.body as Uint8Array).equals(original)).toBe(true);
            if (scenario.includes("回执")) throw new Error("回执丢失");
            return Response.json(receipt);
          }
          if (path.endsWith("/receipt")) {
            queries++;
            expect(JSON.parse(String(init?.body))).toEqual({ previewId: "my-preview" });
            if (scenario === "回执无法核对") return Response.json({}, { status: 409 });
            return Response.json(receipt);
          }
          throw new Error(path);
        },
      };
      const run = runVoicePublishCli([file, "--server", "http://localhost/family/"], io);
      if (scenario === "正常换声" || scenario === "丢失回执") {
        await expect(run).resolves.toBe(0);
        expect(logs.join(" ")).toContain("已发布并核实");
      } else if (scenario === "预览缺编号") {
        await expect(run).rejects.toThrow(/预览确认不完整/);
        expect(logs.join(" ")).toContain("尚未发送");
      } else if (scenario === "原件变化") {
        await expect(run).rejects.toThrow(/重新预检和复听/);
      } else if (scenario === "出现合成清单" || scenario === "出现复用清单") {
        await expect(run).rejects.toThrow(/不能按本人录音/);
      } else if (scenario.startsWith("确认期间")) {
        await expect(run).rejects.toThrow(/确认期间/);
      } else {
        await expect(run).rejects.toThrow(/回执丢失|提交后/);
        expect(logs.join(" ")).toContain("结果待核对");
        expect(logs.join(" ")).not.toContain("已发布并核实");
      }
      expect(previews).toBe(scenario.startsWith("确认期间") || scenario === "原件变化" || scenario.startsWith("出现") ? 0 : 1);
      expect(uploads).toBe(scenario === "预览缺编号" ? 0 : previews);
      expect(queries).toBe(scenario.includes("回执") ? 1 : 0);
      expect(played.length).toBeGreaterThan(0);
      expect(played.every(path => !existsSync(path))).toBe(true);
    }
  );

  it.each(["stop", "revoke", "delete", "set-default"])("%s 操作只执行一次，丢失回执后按原站点核实最新状态", async action => {
    const original = { id: "id-01", status: action === "delete" ? "revoked" : "active",
      mine: true, scope: "family", targets: [], timbre: "male", scriptId: "T022-r1" };
    for (const changed of [true, false]) {
      const logs: string[] = [];
      const args = ["admin", action === "set-default" ? "male" : action];
      let reads = 0, writes = 0;
      const io: CliIo = {
        isInteractive: true, clearScreen() {}, log: m => logs.push(m), error: m => logs.push(m),
        askSecret: async () => "synthetic", ask: async () => args.shift()!, playAudio: async () => false,
        async fetchFn(input) {
          const url = new URL(String(input));
          expect(url.pathname).toMatch(/^\/family\/api\//);
          if (url.pathname.endsWith("/login")) return Response.json({ sessionId: "test", user: { role: "admin" } },
            { headers: { "set-cookie": "yx_session=test" } });
          if (url.pathname.endsWith("/voices")) {
            reads++;
            const updated = writes && changed;
            const releases = !updated ? [original] : action === "delete" ? [] :
              [{ ...original, status: action === "stop" ? "stopped" : "revoked" }];
            return Response.json({ releases, options: [], version: updated ? "v2" : "v1", defaultTimbre: updated ? "male" : "default" });
          }
          if (url.pathname.endsWith("/change") || url.pathname.endsWith("/default-timbre")) {
            writes++;
            throw new Error("lost ack");
          }
          return Response.json({});
        },
      };
      const run = runVoicePublishCli([action, action === "set-default" ? "male" : original.id,
        "--server", "http://localhost/family"], io);
      if (changed) {
        await expect(run).resolves.toBe(0);
        expect(logs.join(" ")).toContain("已核对当前状态");
      } else await expect(run).rejects.toThrow(/尚未核实操作结果.*family/);
      expect([writes, reads]).toEqual([1, 2]);
    }
  });

  it("020 旧库升级至 021_voice_catalog：存量记录无损归入 (T022-r1, default)，并允许同范围多音色与多稿本并存", () => {
    const db = new DatabaseSync(":memory:");
    try {
      db.exec("PRAGMA foreign_keys = ON;");
      db.exec("CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at TEXT NOT NULL);");
      db.function("yangxia_assessment_revisions", () => 1);
      db.function("yangxia_assessment_revisions_020", () => 1);
      for (const m of MIGRATIONS.filter((x) => x.version <= 20)) {
        db.exec(m.sql);
        db.prepare("INSERT INTO schema_migrations VALUES (?, ?, '2026-12-30T00:00:00Z')").run(m.version, m.name);
      }
      db.prepare("INSERT INTO users (id,username,password_hash,role,created_at) VALUES ('u1','admin','h','admin','2026-12-30')").run();
      db.prepare(`INSERT INTO profiles (id,code,owner_user_id,is_managed,profile_json,created_at,updated_at)
        VALUES ('p1','甲','u1',0,'{"age":"a18"}','2026-12-30','2026-12-30')`).run();
      db.prepare(`INSERT INTO voice_releases (id,author_id,scope,status,revision,digest,choices,edit,updated_at)
        VALUES ('r1','u1','family','active','rev-1','dig-1','[]','e1','2026-12-30')`).run();
      db.prepare(`INSERT INTO voice_grants (release_id,permission,user_id,profile_id,grant_id,choice)
        VALUES ('r1','perm-1','u1','p1','g1','c1')`).run();

      // 执行升级至最新（含 021_voice_catalog）
      runMigrations(db);

      const migrated = db.prepare("SELECT script_id, timbre FROM voice_releases WHERE id='r1'").get() as {
        script_id: string;
        timbre: string;
      };
      expect(migrated).toEqual({ script_id: "T022-r1", timbre: "default" });
      expect(db.prepare("SELECT permission FROM voice_grants WHERE release_id='r1'").get()?.permission).toBe("perm-1");

      // 同 family 范围允许并存 female、male 与另一稿本 T023-r1，但拒绝同 (scope, script_id, timbre) 重复激活
      db.prepare(`INSERT INTO voice_releases (id,author_id,scope,status,script_id,timbre,revision,digest,choices,edit,updated_at)
        VALUES ('r2','u1','family','active','T022-r1','female','rev-2','dig-2','[]','e2','2026-12-31')`).run();
      db.prepare(`INSERT INTO voice_releases (id,author_id,scope,status,script_id,timbre,revision,digest,choices,edit,updated_at)
        VALUES ('r3','u1','family','active','T022-r1','male','rev-3','dig-3','[]','e3','2026-12-31')`).run();
      db.prepare(`INSERT INTO voice_releases (id,author_id,scope,status,script_id,timbre,revision,digest,choices,edit,updated_at)
        VALUES ('r4','u1','family','active','T023-r1','female','rev-4','dig-4','[]','e4','2026-12-31')`).run();
      expect(() =>
        db
          .prepare(`INSERT INTO voice_releases (id,author_id,scope,status,script_id,timbre,revision,digest,choices,edit,updated_at)
          VALUES ('r5','u1','family','active','T022-r1','female','rev-5','dig-5','[]','e5','2026-12-31')`)
          .run(),
      ).toThrow();
      // 非法字符集的音色标识被 SQLite CHECK 拦截
      expect(() =>
        db
          .prepare(`INSERT INTO voice_releases (id,author_id,scope,status,script_id,timbre,revision,digest,choices,edit,updated_at)
          VALUES ('r6','u1','family','active','T022-r1','../bad','rev-6','dig-6','[]','e6','2026-12-31')`)
          .run(),
      ).toThrow();
    } finally {
      db.close();
    }
  });

  it("CLI 非交互调用与免审参数被硬拦截；整包交互式发布、多音色选择、同课多稿本、v1/v2 兼容及防跨稿本借用全部成立", async () => {
    const s = (srv = await createTestServer());
    const auth = { username: "voice-admin", password: "VoiceAdmin2026!" };
    const post = (body: unknown) => ({
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    const init = await s.req("/api/setup/init", post({ ...auth, setupCode: TEST_SETUP_CODE }));
    expect(init.ok).toBe(true);
    const cookie = init.headers.get("set-cookie")!.split(";")[0];
    const web = async (url: string, body?: unknown) => {
      const res = await s.req(url, {
        cookie,
        csrf: true,
        origin: "http://localhost",
        prepareAdultFixture: true,
        ...(body === undefined ? {} : post(body)),
      });
      expect(res.ok, await res.clone().text()).toBe(true);
      return res.json();
    };

    const { id: profileId } = await web("/api/profiles", {
      profile: makeA18HomeProfile(s.ctx.templates.current().manifest, "多音色甲"),
      initialAssessment: {
        schema: ASSESS_FORMAT,
        date: "2026-11-02",
        kind: "入门",
        base: 0,
        tests: [{ id: "pushup-test", level: 2, value: 8 }],
        conclusion: {},
      },
    });
    const publishedA = await web(`/api/profiles/${profileId}/courses/publish`, { week: 1, day: "A" });
    const publishedB = await web(`/api/profiles/${profileId}/courses/publish`, { week: 1, day: "B" });

    // 从真实导出的 A 日第 2 项（itemIndex=1）提取指纹，构造一个非 50 秒的受控测试稿本 T023-r1，验证同课多段与非 50s 动态长度
    const courseA = publishedA.envelope.course;
    const item1 = courseA.blocks[0].items[1];
    const planA = buildPlayerPlan(courseA);
    const ex1Events = planA.timeline.events.filter((e: { phaseGroup: string }) => e.phaseGroup === "ex-1-explain");
    const item1Sec = ex1Events.length;
    const remindersA = courseA.coaching?.explain?.reminders ?? [];
    const item1CuesHash = sha256Hex(
      JSON.stringify([
        item1.cues.breath,
        item1.cues.how,
        item1.cues.points,
        item1.cues.errors,
        item1.cues.force,
        ...remindersA.map((r: { id: string; at: string; text: string }) => [r.id, r.at, r.text]),
      ]),
    );
    const item1NarrationHash = sha256Hex(ex1Events[0].narration ?? "");

    const t023Spec = defineVoiceScript({
      scriptId: "T023-r1",
      title: item1.name,
      totalSeconds: item1Sec,
      scopeNote: "合成多稿本联调样例",
      sections: [
        {
          start: 0,
          end: 10,
          label: "呼吸",
          shortLabel: "呼吸",
          column: 0,
          independent: true,
          original: item1.cues.breath ?? "呼吸",
          script: "呼吸口播",
          focus: "核对呼吸",
        },
        {
          start: 10,
          end: item1Sec - 1,
          label: "做法与结束提醒",
          shortLabel: "做法与提醒",
          column: 4,
          independent: true,
          original: item1.cues.how,
          script: "做法与提醒口播",
          focus: "核对结尾留白",
        },
      ],
      match: {
        planFormat: "yangxia.plans/1",
        templatesVersion: courseA.source.templates,
        approvedProducts: new Map([[courseA.source.product, courseA.age]]),
        phase: courseA.source.phase,
        segmentType: courseA.source.type,
        week: 1,
        day: "A",
        blockKind: "sets",
        exercise: item1.exercise,
        exerciseName: item1.name,
        mode: item1.mode,
        perSide: Boolean(item1.perSide),
        alternate: Boolean(item1.alternate),
        tempo: item1.tempo,
        cuesHash: item1CuesHash,
        narrationHash: item1NarrationHash,
      },
    });
    cleanups.push(registerTestVoiceScript(t023Spec));

    // 同时构造一个 B 日首项的受控测试稿本 T108-r1，验证非 W1A 日课程在 v2 协议可同步、v1 协议不暴露
    const courseB = publishedB.envelope.course;
    const itemB0 = courseB.blocks[0].items[0];
    const planB = buildPlayerPlan(courseB);
    const exB0Events = planB.timeline.events.filter((e: { phaseGroup: string }) => e.phaseGroup === "ex-0-explain");
    const remindersB = courseB.coaching?.explain?.reminders ?? [];
    const t108Spec = defineVoiceScript({
      scriptId: "T108-r1",
      title: itemB0.name,
      totalSeconds: exB0Events.length,
      scopeNote: "B 日非 W1A 联调样例",
      sections: [
        {
          start: 0,
          end: exB0Events.length - 1,
          label: "全程讲解",
          shortLabel: "全程讲解",
          column: 0,
          independent: true,
          original: itemB0.cues.how,
          script: "B 日口播",
          focus: "核对 B 日",
        },
      ],
      match: {
        planFormat: "yangxia.plans/1",
        templatesVersion: courseB.source.templates,
        approvedProducts: new Map([[courseB.source.product, courseB.age]]),
        phase: courseB.source.phase,
        segmentType: courseB.source.type,
        week: 1,
        day: "B",
        blockKind: courseB.blocks[0].kind,
        exercise: itemB0.exercise,
        exerciseName: itemB0.name,
        mode: itemB0.mode,
        perSide: Boolean(itemB0.perSide),
        alternate: Boolean(itemB0.alternate),
        tempo: itemB0.tempo,
        cuesHash: sha256Hex(
          JSON.stringify([
            itemB0.cues.breath,
            itemB0.cues.how,
            itemB0.cues.points,
            itemB0.cues.errors,
            itemB0.cues.force,
            ...remindersB.map((r: { id: string; at: string; text: string }) => [r.id, r.at, r.text]),
          ]),
        ),
        narrationHash: sha256Hex(exB0Events[0].narration ?? ""),
      },
    });
    cleanups.push(registerTestVoiceScript(t108Spec));

    // 构建合成 female 包（含 T022-r1 + T023-r1）与 male 单文件（仅 T022-r1）
    const rootDir = mkTemp();
    const femalePack = join(rootDir, "female");
    mkdirSync(join(femalePack, "t022/official_yxsg"), { recursive: true });
    mkdirSync(join(femalePack, "t023/official_yxsg"), { recursive: true });
    const femaleT022 = makeValidWavForSpec(T022_R1_SPEC, 220);
    const femaleT023 = makeValidWavForSpec(t023Spec, 260);
    writeFileSync(join(femalePack, "t022/official_yxsg/T022-r1_full_50s.wav"), femaleT022);
    writeFileSync(join(femalePack, "t023/official_yxsg/T023-r1_full.wav"), femaleT023);

    const maleT022Path = join(rootDir, "male_T022.wav");
    const maleT022 = makeValidWavForSpec(T022_R1_SPEC, 130);
    writeFileSync(maleT022Path, maleT022);

    const femaleT108Path = join(rootDir, "female_T108.wav");
    const femaleT108 = makeValidWavForSpec(t108Spec, 310);
    writeFileSync(femaleT108Path, femaleT108);

    // 1. 离线 check 通过
    const report = checkVoiceTarget({ packDir: femalePack });
    expect(report.timbre).toBe("female");
    expect(report.scripts.map((x) => x.scriptId)).toEqual(["T022-r1", "T023-r1"]);

    // 2. 免审开关与非 TTY 调用必须被硬拒绝
    await expect(
      runVoicePublishCli(["--pack", femalePack, "--yes"], {
        isInteractive: true,
        log() {},
        error() {},
        clearScreen() {},
        ask: async () => "",
        askSecret: async () => "",
        playAudio: async () => true,
      }),
    ).rejects.toThrow(/禁止使用免审/);

    await expect(
      runVoicePublishCli(["--pack", femalePack], {
        isInteractive: false,
        log() {},
        error() {},
        clearScreen() {},
        ask: async () => "",
        askSecret: async () => "",
        playAudio: async () => true,
      }),
    ).rejects.toThrow(/交互式终端/);

    // 辅助：将 CLI 的 fetch 桥接到 Hono 测试服务
    const appFetch: typeof fetch = async (input, init) =>
      s.app.request(input instanceof Request ? input : new Request(String(input), init));

    function makeInteractiveIo(
      answers: string[],
      secret: string,
      opts?: { fetchOverride?: typeof fetch; playResults?: PlayAudioResult[] },
    ) {
      const logs: string[] = [];
      let cleared = 0;
      const queue = [...answers];
      const playQueue = opts?.playResults ? [...opts.playResults] : null;
      const io: CliIo = {
        isInteractive: true,
        fetchFn: opts?.fetchOverride ?? appFetch,
        log: (m) => logs.push(m),
        error: (m) => logs.push("ERR:" + m),
        clearScreen: () => {
          cleared++;
        },
        ask: async (p) => {
          logs.push("ASK:" + p);
          if (!queue.length) throw new Error("回答队列耗尽：" + p);
          return queue.shift()!;
        },
        askSecret: async () => secret,
        playAudio: async () => (playQueue && playQueue.length ? playQueue.shift()! : "completed"),
      };
      return { io, logs, getCleared: () => cleared };
    }

    // 2b. 默认端口与服务端 config.ts (3000) 对齐；端口不可达时在询问账号密码前即快速失败提示
    const origUrl = process.env.YANGXIA_SERVER_URL;
    const origPort = process.env.PORT;
    try {
      delete process.env.YANGXIA_SERVER_URL;
      delete process.env.PORT;
      expect(parseCliArgs(["status"]).serverUrl).toBe("http://127.0.0.1:3000");
    } finally {
      if (origUrl !== undefined) process.env.YANGXIA_SERVER_URL = origUrl;
      if (origPort !== undefined) process.env.PORT = origPort;
    }
    const unreachableIo = makeInteractiveIo([], auth.password, {
      fetchOverride: async () => {
        throw new Error("ECONNREFUSED");
      },
    });
    await expect(
      runVoicePublishCli(["status", "--server", "http://127.0.0.1:39999"], unreachableIo.io),
    ).rejects.toThrow(/无法连接养夏服务端/);
    expect(unreachableIo.logs.some((l) => l.startsWith("ASK:"))).toBe(false);

    let sentCount = 0, recoveredCount = 0;
    const loseFirstReceipt: typeof fetch = async (input, init) => {
      const res = await appFetch(input, init);
      const path = new URL(String(input)).pathname;
      if (path.endsWith("/publish") && ++sentCount === 1 && res.ok) throw new Error("响应丢失");
      if (path.endsWith("/receipt")) recoveredCount++;
      return res;
    };

    // 3. 通过 CLI 整包交互式发布 female（T022-r1 + T023-r1）到 family 范围并设为家庭默认音色（同时验证盲听中途 Ctrl+C 中断会要求重播完整）
    const run1 = makeInteractiveIo(
      [
        auth.username,
        "", // T022 对照完毕进入盲听
        "p", // 盲听第一次试听（模拟中途按 Ctrl+C 返回 interrupted）
        "", // 中断后直接回车 -> 被拦截提醒完整播完
        "p", // 盲听第二次试听（完整播完 completed）
        "", // 盲听完成通过
        "T022-r1", // 本人输入稿本号确认
        "", // T023 对照完毕进入盲听
        "", // 未播放时不能用回车代替外部听完
        "p", // 本机播放器不可用，回车仍不能跳过
        "",
        "e", // 本人确认在独立播放器听完
        "T023-r1", // 本人输入稿本号确认
        "2", // family 范围
        "1", // 选第 1 个账号（voice-admin）
        "y", // 设为家庭默认音色
        "发布", // 最终确认
      ],
      auth.password,
      { playResults: ["interrupted", "completed", "unavailable"], fetchOverride: loseFirstReceipt },
    );
    expect(await runVoicePublishCli(["--pack", femalePack, "--server", "http://localhost"], run1.io)).toBe(0);
    expect(sentCount).toBe(2); // 第一篇只查回执，第二篇沿用回执版本
    expect(recoveredCount).toBe(1);
    expect(run1.logs.filter(l => l.includes("已发布并核实"))).toHaveLength(2);
    expect(run1.getCleared()).toBe(2); // 两篇盲听前均清屏折叠台词
    expect(run1.logs.filter((l) => l.includes("请勿跳过盲听末尾核对"))).toHaveLength(3);
    expect(run1.logs.filter((l) => l.includes("程序播放完毕"))).toHaveLength(1);
    expect(run1.logs.filter((l) => l.includes("本人确认已在外部播放器"))).toHaveLength(1);
    expect(run1.logs.join(" ")).toContain("短口令未发布");

    // 验证 CLI 会话已在 finally 中自动登出（最新创建的 web 会话已写入 revoked_at）
    const cliSess = s.ctx
      .getDb()
      .prepare("SELECT revoked_at FROM auth_sessions WHERE device_name='养夏声音发布终端' ORDER BY created_at DESC LIMIT 1")
      .get() as { revoked_at: string | null };
    expect(cliSess.revoked_at).toBeTruthy();

    // 预建第二个尚无档案的家庭成员账号 z-member（字母序排在 voice-admin 之后，保持 [1]=voice-admin, [2]=z-member）
    await web("/api/admin/users", { username: "z-member", password: "MemberPassword2026!", role: "member" });

    // 4. 再通过 CLI 发布 male 版 T022-r1（同时勾选 1,2 两个账号，此时 z-member 尚无档案）以及 female 版 B 日 T108-r1
    const runMale = makeInteractiveIo(
      [auth.username, "", "e", "T022-r1", "2", "1,2", "n", "发布"],
      auth.password,
    );
    expect(
      await runVoicePublishCli([maleT022Path, "--timbre", "male", "--server", "http://localhost"], runMale.io),
    ).toBe(0);

    const runB = makeInteractiveIo(
      [auth.username, "", "e", "T108-r1", "2", "1", "n", "发布"],
      auth.password,
    );
    expect(
      await runVoicePublishCli([femaleT108Path, "--timbre", "female", "--server", "http://localhost"], runB.io),
    ).toBe(0);

    // 5. 移动端协议验证：v1 仅收 W1A 的单条 T022-r1（默认 female）；v2 收同课 2 段 + B 日 1 段，且可按 X-YangXia-Voice-Timbre 切换 male
    const { token } = await (await s.req("/api/auth/login", post({ ...auth, kind: "mobile_account" }))).json();
    const grant = String(s.ctx.getDb().prepare("SELECT grant_id FROM profiles WHERE id=?").get(profileId)!.grant_id);

    const v1Headers = {
      "X-YangXia-Grant": grant,
      "X-YangXia-Voice": "1",
      "X-YangXia-Calendar": "1",
      "X-YangXia-Activities": "1",
    };
    const v1Res = await (await s.req(`/api/mobile/profiles/${profileId}/voices`, { token, headers: v1Headers })).json();
    expect(v1Res.voices).toHaveLength(1);
    expect(v1Res.voices[0].digest).toBe(sha256Hex(femaleT022));
    expect(v1Res.voices[0].scriptId).toBeUndefined();

    const v2FemaleHeaders = { ...v1Headers, "X-YangXia-Voice": "2", "X-YangXia-Voice-Timbre": "female" };
    const v2Female = await (
      await s.req(`/api/mobile/profiles/${profileId}/voices`, { token, headers: v2FemaleHeaders })
    ).json();
    expect(v2Female.voices.map((v: { scriptId: string; timbre: string }) => `${v.scriptId}:${v.timbre}`).sort()).toEqual([
      "T022-r1:female",
      "T023-r1:female",
      "T108-r1:female",
    ]);

    const v2MaleHeaders = { ...v1Headers, "X-YangXia-Voice": "2", "X-YangXia-Voice-Timbre": "male" };
    const v2Male = await (
      await s.req(`/api/mobile/profiles/${profileId}/voices`, { token, headers: v2MaleHeaders })
    ).json();
    // T022-r1 命中 male，T023-r1 与 T108-r1 无 male 时平滑回退站点默认 female！
    expect(v2Male.voices.map((v: { scriptId: string; timbre: string }) => `${v.scriptId}:${v.timbre}`).sort()).toEqual([
      "T022-r1:male",
      "T023-r1:female",
      "T108-r1:female",
    ]);

    // 6. 单课多段下载成功，且严禁跨稿本借用（拿 B 日课程 ID 去请求 A 日 T022-r1 的 revision/permission 必返 404）
    const clipT022 = v2Female.voices.find((v: { scriptId: string }) => v.scriptId === "T022-r1")!;
    const clipT023 = v2Female.voices.find((v: { scriptId: string }) => v.scriptId === "T023-r1")!;
    const clipT108 = v2Female.voices.find((v: { scriptId: string }) => v.scriptId === "T108-r1")!;

    const dlT023 = await s.req(`/api/mobile/courses/${clipT023.courseRecordId}/voice`, {
      token,
      headers: {
        ...v2FemaleHeaders,
        "X-YangXia-Voice-Revision": clipT023.revision,
        "X-YangXia-Voice-Permission": clipT023.permission,
        "X-YangXia-Voice-Snapshot": clipT023.snapshotHash,
        "X-YangXia-Voice-Script": "T023-r1",
      },
    });
    expect(dlT023.status).toBe(200);
    expect(Buffer.from(await dlT023.arrayBuffer()).length).toBe(t023Spec.wavBytes);

    // 跨课跨稿本借用尝试：用 B 日课程快照 + T022-r1 的有效授权请求下载 -> 404
    const crossBorrow = await s.req(`/api/mobile/courses/${clipT108.courseRecordId}/voice`, {
      token,
      headers: {
        ...v2FemaleHeaders,
        "X-YangXia-Voice-Revision": clipT022.revision,
        "X-YangXia-Voice-Permission": clipT022.permission,
        "X-YangXia-Voice-Snapshot": clipT108.snapshotHash,
      },
    });
    expect(crossBorrow.status).toBe(404);

    // 7. 练中切换默认音色为 male 时，正在使用 female 的 permission 仍在 allowedPermissions 中保活（不误触发安全撤回）
    const setDefIo = makeInteractiveIo([auth.username, "male"], auth.password);
    expect(await runVoicePublishCli(["set-default", "male", "--server", "http://localhost"], setDefIo.io)).toBe(0);
    const afterSwitch = await (
      await s.req(`/api/mobile/profiles/${profileId}/voices`, {
        token,
        headers: { ...v1Headers, "X-YangXia-Voice": "2" },
      })
    ).json();
    expect(afterSwitch.voices.find((v: { scriptId: string }) => v.scriptId === "T022-r1")!.timbre).toBe("male");
    expect(afterSwitch.allowedPermissions).toContain(clipT022.permission);

    // 8. 网页端旧请求（不带 scriptId / timbre）仍可独立发布 default 音色而不被 CLI 的 female/male 误锁
    const adminState = await web("/api/admin/voices");
    const { previewId: webPreview } = await web("/api/admin/voices/preview", {
      approved: true,
      version: adminState.version,
      scope: "family",
      targets: adminState.options.map((o: { id: string }) => o.id),
    });
    const webUpload = await s.req("/api/admin/voices/publish", {
      cookie,
      csrf: true,
      origin: "http://localhost",
      method: "POST",
      headers: { "Content-Type": "audio/wav", "X-YangXia-Preview": webPreview },
      body: makeValidWavForSpec(T022_R1_SPEC, 400),
    });
    expect(webUpload.status).toBe(200);

    // 9. 替换既有同槽位录音时默认 renew=[]（保留原 permission 且不自动纳入 z-member 后来新建的成人档案）；显式选 y 才重新授权纳入新档案
    const memberLoginWeb = await s.req("/api/auth/login", post({ username: "z-member", password: "MemberPassword2026!", kind: "web" }));
    expect(memberLoginWeb.ok).toBe(true);
    const memberCookie = memberLoginWeb.headers.get("set-cookie")!.split(";")[0];
    const memberWeb = async (url: string, body?: unknown) => {
      const res = await s.req(url, {
        cookie: memberCookie,
        csrf: true,
        origin: "http://localhost",
        prepareAdultFixture: true,
        ...(body === undefined ? {} : post(body)),
      });
      expect(res.ok, await res.clone().text()).toBe(true);
      return res.json();
    };
    const { id: laterProfileId } = await memberWeb("/api/profiles", {
      profile: makeA18HomeProfile(s.ctx.templates.current().manifest, "后建乙"),
      initialAssessment: {
        schema: ASSESS_FORMAT,
        date: "2026-11-02",
        kind: "入门",
        base: 0,
        tests: [{ id: "pushup-test", level: 2, value: 8 }],
        conclusion: {},
      },
    });
    await memberWeb(`/api/profiles/${laterProfileId}/courses/publish`, { week: 1, day: "A" });
    const { token: memberMobileToken } = await (
      await s.req("/api/auth/login", post({ username: "z-member", password: "MemberPassword2026!", kind: "mobile_account" }))
    ).json();
    const laterGrant = String(s.ctx.getDb().prepare("SELECT grant_id FROM profiles WHERE id=?").get(laterProfileId)!.grant_id);
    const laterHeaders = { ...v2MaleHeaders, "X-YangXia-Grant": laterGrant };

    const maleT022V2Path = join(rootDir, "male_T022_v2.wav");
    writeFileSync(maleT022V2Path, makeValidWavForSpec(T022_R1_SPEC, 145));
    const beforeMaleClip = v2Male.voices.find((v: { scriptId: string }) => v.scriptId === "T022-r1")!;

    // 9a. 替换 male T022-r1 时对「是否重新授权纳入新增档案」回答默认 n -> 原档案 permission 不变，z-member 后建档案仍不获准 male
    const replaceKeepIo = makeInteractiveIo(
      [auth.username, "", "e", "T022-r1", "2", "1,2", "n", "n", "发布"],
      auth.password,
    );
    expect(
      await runVoicePublishCli([maleT022V2Path, "--timbre", "male", "--server", "http://localhost"], replaceKeepIo.io),
    ).toBe(0);
    const afterKeepP1 = await (await s.req(`/api/mobile/profiles/${profileId}/voices`, { token, headers: v2MaleHeaders })).json();
    expect(afterKeepP1.voices.find((v: { scriptId: string }) => v.scriptId === "T022-r1")!.permission).toBe(beforeMaleClip.permission);
    const afterKeepP2 = await (
      await s.req(`/api/mobile/profiles/${laterProfileId}/voices`, { token: memberMobileToken, headers: laterHeaders })
    ).json();
    expect(afterKeepP2.voices).toEqual([]);

    // 9b. 再次替换 male T022-r1 时显式回答 y -> z-member 后建档案正式获得 male 授权
    const replaceRenewIo = makeInteractiveIo(
      [auth.username, "", "e", "T022-r1", "2", "1,2", "n", "y", "发布"],
      auth.password,
    );
    expect(
      await runVoicePublishCli([maleT022V2Path, "--timbre", "male", "--server", "http://localhost"], replaceRenewIo.io),
    ).toBe(0);
    const afterRenewP2 = await (
      await s.req(`/api/mobile/profiles/${laterProfileId}/voices`, { token: memberMobileToken, headers: laterHeaders })
    ).json();
    expect(afterRenewP2.voices.find((v: { scriptId: string }) => v.scriptId === "T022-r1")?.timbre).toBe("male");

    // 10. 停用/撤回当前默认音色（male）唯一的激活家庭讲解后，站点 defaultTimbre 自动回落为 default，且未撤回前 delete 在提问前即被拒绝
    const stateBeforeStop = await web("/api/admin/voices");
    expect(stateBeforeStop.defaultTimbre).toBe("male");
    const maleRel = stateBeforeStop.releases.find((r: { timbre: string; status: string }) => r.timbre === "male" && r.status === "active")!;
    const badDeleteIo = makeInteractiveIo([auth.username], auth.password);
    await expect(
      runVoicePublishCli(["delete", maleRel.id.slice(0, 8), "--server", "http://localhost"], badDeleteIo.io),
    ).rejects.toThrow(/请先执行「revoke/);

    const stopMaleIo = makeInteractiveIo([auth.username, "stop"], auth.password);
    expect(
      await runVoicePublishCli(["stop", maleRel.id.slice(0, 8), "--server", "http://localhost"], stopMaleIo.io),
    ).toBe(0);
    const stateAfterStop = await web("/api/admin/voices");
    expect(stateAfterStop.defaultTimbre).toBe("default");
  });
});
