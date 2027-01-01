// 验收多稿本 × 多音色语音目录、021 数据库迁移、新旧客户端协议兼容、跨稿本防借用及 CLI 交互式整包发布闭环。
import { DatabaseSync } from "node:sqlite";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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

  it.each(["原件变化", "确认期间撤回", "确认期间移出成员", "预览缺编号", "丢失回执", "回执无法核对", "发布后他端修改", "正常换声"])(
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
          if (answer === "发布") submitted = true;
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
      } else if (scenario.startsWith("确认期间")) {
        await expect(run).rejects.toThrow(/确认期间/);
      } else {
        await expect(run).rejects.toThrow(/回执丢失|提交后/);
        expect(logs.join(" ")).toContain("结果待核对");
        expect(logs.join(" ")).not.toContain("已发布并核实");
      }
      expect(previews).toBe(scenario.startsWith("确认期间") || scenario === "原件变化" ? 0 : 1);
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
        "", // 盲听完成
        "T023-r1", // 本人输入稿本号确认
        "2", // family 范围
        "1", // 选第 1 个账号（voice-admin）
        "y", // 设为家庭默认音色
        "发布", // 最终确认
      ],
      auth.password,
      { playResults: ["interrupted", "completed"], fetchOverride: loseFirstReceipt },
    );
    expect(await runVoicePublishCli(["--pack", femalePack, "--server", "http://localhost"], run1.io)).toBe(0);
    expect(sentCount).toBe(2); // 第一篇只查回执，第二篇沿用回执版本
    expect(recoveredCount).toBe(1);
    expect(run1.logs.filter(l => l.includes("已发布并核实"))).toHaveLength(2);
    expect(run1.getCleared()).toBe(2); // 两篇盲听前均清屏折叠台词
    expect(run1.logs.some((l) => l.includes("请勿跳过盲听末尾核对"))).toBe(true);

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
      [auth.username, "", "", "T022-r1", "2", "1,2", "n", "发布"],
      auth.password,
    );
    expect(
      await runVoicePublishCli([maleT022Path, "--timbre", "male", "--server", "http://localhost"], runMale.io),
    ).toBe(0);

    const runB = makeInteractiveIo(
      [auth.username, "", "", "T108-r1", "2", "1", "n", "发布"],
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
      [auth.username, "", "", "T022-r1", "2", "1,2", "n", "n", "发布"],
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
      [auth.username, "", "", "T022-r1", "2", "1,2", "n", "y", "发布"],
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
