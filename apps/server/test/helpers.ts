// 服务端集成测试助手：内存 SQLite + 低成本测试 scrypt + 可注入时钟 + 真模板/离线样例自动加载。
import { sha256Hex } from "../src/crypto/tokens.ts";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ASSESS_FORMAT,
  PROFILE_FORMAT,
  type Manifest,
  requiredConsents,
  healthVersion,
} from "@yangxia/course-core";
import { templatesDir } from "@yangxia/course-core/node";
import type { AgentRuntime } from "../src/agent/runtime/interface.ts";
import { memorySetupCode } from "../src/auth/setup-code.ts";
import { createApp } from "../src/app.ts";
import { MIN_ANDROID_VERSION_CODE } from "../src/auth/client-version.ts";
import { createTrustedProxyMatcher, type ServerConfig } from "../src/config.ts";
import { createServerContext, type ServerContext } from "../src/context.ts";
import { openDatabase } from "../src/db/database.ts";
import { consentChannel } from "../src/db/settings.ts";
import type { ProfileRowMeta } from "../src/db/lock.ts";
import { consentContext } from "../src/domain/consent-ops.ts";
import { TemplatesManager, type TemplatesSnapshot } from "../src/templates/manager.ts";

import { fixtureTemplateDir } from "./fixture-templates.ts";

export const FAST_SCRYPT = { N: 1024, r: 8, p: 1, keylen: 64 };
/** 测试服务端的首次初始化口令（生产环境由启动时生成、写日志和数据目录）。 */
export const TEST_SETUP_CODE = "TEST-SETU-PCOD";

let cachedRealManager: TemplatesSnapshot | null = null;
async function getSnapshot(tempDir: string): Promise<TemplatesSnapshot> {
  if (!(await templatesDir())) return (await TemplatesManager.create(fixtureTemplateDir(tempDir))).current();
  cachedRealManager ??= (await TemplatesManager.create()).current();
  return cachedRealManager;
}

export interface TestResponse extends Response {
  json(): Promise<any>;
}

type ReqInit = RequestInit & { prepareAdultFixture?: boolean; rawIdentity?: boolean; token?: string; cookie?: string; csrf?: boolean; origin?: string; remoteIp?: string; rawConsent?: boolean; client?: string; legacySpeech?: boolean };

/** 测试用：照现在的版本把这份档案要的确认直接补进库里（训练、菜单都补）。只给测试用，正经的确认只能走确认接口。 */
export function confirmAll(srv: Pick<TestServerHandle, "ctx">, profileId: string): void {
  const db = srv.ctx.getDb();
  const snap = srv.ctx.templates.current();
  const meta = db.prepare("SELECT * FROM profiles WHERE id = ?").get(profileId) as unknown as ProfileRowMeta;
  for (const scope of ["训练", "菜单"] as const) {
    const ctx = consentContext(db, snap, meta, scope);
    for (const n of requiredConsents(String(meta.age), { managed: ctx.managed })) {
      const version = n.kind === "健康信息" ? ctx.healthVersion : ctx.riskVersion;
      if (!version) continue;
      db.prepare(
        `INSERT INTO consents (id, profile_id, kind, scope, version, by_whom, via, actor_user_id, session_kind, product, template_version, consent_date, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, '2026-11-02', '2026-11-02T00:00:00.000Z')`,
      ).run(`${profileId}-${scope}-${n.kind}-${n.by}-${version}-${Math.random()}`, profileId, n.kind, scope, version, n.by,
        n.by === "本人" && ctx.managed ? "网页·当面" : n.by === "本人" && meta.age === "a13" ? "手机" : "网页",
        meta.owner_user_id, n.by === "本人" && !ctx.managed && meta.age === "a13" ? "mobile_bound" : "web");
    }
  }
}

/** 建档请求里补上健康信息的确认（测试不关心确认的用；关心的用 rawConsent）。 */
function withConsents(body: string, seenVersion: string): string {
  const o = JSON.parse(body) as Record<string, any>;
  if (o.consents) return body;
  const minor = ["a06", "a13"].includes(o.profile?.age) || ["小学", "初中", "高中"].includes(o.input?.answers?.stage);
  return JSON.stringify({ ...o, consents: [{ kind: "健康信息", by: minor ? "监护人" : "本人", inPerson: o.isManaged === true && !minor, seenVersion }] });
}

export interface TestServerHandle {
  app: ReturnType<typeof createApp>;
  ctx: ServerContext;
  tempDir: string;
  setNow(d: Date): void;
  getNow(): Date;
  /** rawConsent：建档请求原样发，不替测试补确认；client：手机接口的版本头（默认够新，"" 是不带）。 */
  req(path: string, init?: ReqInit): Promise<TestResponse>;
  cleanup(): void;
}

export async function createTestServer(opts: {
  now?: Date;
  trustedProxies?: string;
  migrateDir?: string;
  fileBackedDb?: boolean;
  masterKey?: Buffer;
  customReloadLoader?: () => Promise<TemplatesSnapshot>;
  agentRuntimeFactory?: () => AgentRuntime;
} = {}): Promise<TestServerHandle> {
  const tempDir = mkdtempSync(join(tmpdir(), "yangxia-srv-test-"));
  const dbPath = opts.fileBackedDb ? join(tempDir, "yangxia.sqlite") : ":memory:";
  const db = openDatabase(dbPath);
  let curNow = opts.now ?? new Date("2026-11-02T03:00:00.000Z");

  const snap = await getSnapshot(tempDir);
  const templates = new TemplatesManager(snap, { explicitDir: snap.dir, customLoader: opts.customReloadLoader });

  const config: ServerConfig = {
    host: "127.0.0.1",
    port: 0,
    dataDir: tempDir,
    dbPath,
    masterKeyPath: join(tempDir, "master.key"),
    backupDir: join(tempDir, "backups"),
    migrateDir: opts.migrateDir,
    trustedProxies: createTrustedProxyMatcher(opts.trustedProxies),
    backupPassphrase: "auto-backup-passphrase-1234",
    defaultTimezone: "Asia/Shanghai",
  };

  const ctx = createServerContext({
    db,
    config,
    templates,
    masterKey: opts.masterKey ?? randomBytes(32),
    scrypt: FAST_SCRYPT,
    now: () => curNow,
    agentRuntimeFactory: opts.agentRuntimeFactory,
    setupCode: memorySetupCode(TEST_SETUP_CODE),
  });

  const app = createApp(ctx);

  async function req(path: string, init: ReqInit = {}): Promise<TestResponse> {
    const headers = new Headers(init.headers);
    if (init.token) headers.set("Authorization", `Bearer ${init.token}`);
    if (init.cookie) headers.set("Cookie", init.cookie);
    if (!init.rawIdentity) {
      if (!headers.has("X-YangXia-Identity")) headers.set("X-YangXia-Identity", "1");
      const displayed = /^\/api\/profiles\/([^/]+)\/(?:consents|pairing-code)$/.exec(path);
      if (displayed && !headers.has("X-YangXia-Grant")) {
        const row = ctx.getDb().prepare("SELECT grant_id FROM profiles WHERE id=?").get(displayed[1]);
        if (row) headers.set("X-YangXia-Grant", String(row.grant_id));
      }
      const credential = init.token ?? /(?:^|; *)yx_session=([^;]+)/.exec(headers.get("Cookie") ?? "")?.[1];
      const session = credential && ctx.getDb().prepare("SELECT id,bound_profile_id FROM auth_sessions WHERE token_hash=?").get(sha256Hex(credential));
      if (session && !headers.has("X-YangXia-Session")) headers.set("X-YangXia-Session", String(session.id));
      if (session && /^\/api\/mobile\/(sessions|day-events)$/.test(path) && typeof init.body === "string" && !headers.has("X-YangXia-Grant")) {
        let id = session.bound_profile_id;
        try { id ??= JSON.parse(init.body).profileId; } catch { /* 格式错误交给路由 */ }
        const grant = typeof id === "string" && ctx.getDb().prepare("SELECT grant_id FROM profiles WHERE id=?").get(id);
        if (grant) headers.set("X-YangXia-Grant", String(grant.grant_id));
      }
    }
    if (init.csrf) headers.set("X-YangXia-CSRF", "1");
    if (init.origin) headers.set("Origin", init.origin);
    const url = path.startsWith("http") ? path : `http://localhost${path}`;
    const env = init.remoteIp ? { incoming: { socket: { remoteAddress: init.remoteIp } } } : { incoming: { socket: { remoteAddress: "127.0.0.1" } } };
    if (/^\/api\/(mobile\/|auth\/(pair|login))/.test(path) && init.client !== "") headers.set("X-YangXia-Client", init.client ?? `android/${MIN_ANDROID_VERSION_CODE}`);
    if (!headers.has("X-YangXia-Course")) headers.set("X-YangXia-Course", "4");
    if (!init.legacySpeech && headers.get("X-YangXia-Course") === "4" && !headers.has("X-YangXia-Speech"))
      headers.set("X-YangXia-Speech", "1");
    const creating = init.method === "POST" && /^\/api\/profiles(\/from-intake|\/import-v1)?$/.test(path) && !init.rawConsent;
    const body = creating && typeof init.body === "string" && !path.endsWith("import-v1") ? withConsents(init.body, healthVersion(consentChannel(ctx.getDb()))) : init.body;
    // 需要完整成人样例的回归测试也必须逐步取得真实接口凭据。rawConsent 保留原样请求，专测旧入口/伪造输入。
    const fixture = init.prepareAdultFixture && creating && typeof body==="string" && path==="/api/profiles" ? JSON.parse(body) : null;
    const res = fixture?.initialAssessment && ["a18","a40"].includes(fixture.profile?.age) && init.cookie
      ? await createAdultFixture(req,init,fixture)
      : (await app.request(url, { ...init, body, headers }, env)) as TestResponse;
    if (creating && res.status === 201) {
      const made = (await res.clone().json()) as { id?: string; report?: { profileId?: string } };
      const id = made.id ?? made.report?.profileId;
      if (id) {
        confirmAll({ ctx }, id);
        // 部分回归专测旧档原有的长周期筛查、既有医生日期或建档时的难度记录。
        // 当前向导不会凭空生成这些旧历史，只在合成库中还原这几个指定字段。
        const p=fixture?.profile;
        if (p && fixture.initialAssessment && ["a18","a40"].includes(p.age) &&
            (p.screening.date!==p.startDate || p.screening.doctorCleared || p.progressLog?.length)) {
          const db=ctx.getDb();
          const old=JSON.parse(String(db.prepare("SELECT profile_json FROM profiles WHERE id=?").get(id)!.profile_json));
          db.prepare("UPDATE profiles SET profile_json=? WHERE id=?").run(
            JSON.stringify({...old,screening:p.screening,progress:p.progress,progressLog:p.progressLog}),id);
          if (p.screening.date!==p.startDate) db.prepare("UPDATE assessments SET assessment_json=json_set(assessment_json,'$.entryEvidence.screeningDate',?) WHERE profile_id=? AND kind='入门'").run(p.screening.date,id);
        }
      }
    }
    return res;
  }

  return {
    app,
    ctx,
    tempDir,
    setNow(d: Date) {
      curNow = d;
    },
    getNow() {
      return curNow;
    },
    req,
    cleanup() {
      ctx.close();
      rmSync(tempDir, { recursive: true, force: true });
    },
  };
}

export function extractSessionCookie(res: Response): string {
  const sc = res.headers.get("set-cookie") ?? "";
  const m = /yx_session=([^;]+)/.exec(sc);
  if (!m) throw new Error(`未找到 yx_session Cookie：${sc}`);
  return `yx_session=${m[1]}`;
}

export function screeningAllNo(manifest: Manifest, age: string, date = "2026-11-02", doctorCleared = false) {
  const items = manifest.intake.screening.find((s) => s.age === age)?.items ?? ["心脏病"];
  return {
    answers: items.map((item) => ({ item, answer: "否" as const })),
    doctorCleared,
    date,
    ...(doctorCleared ? { doctorDate: date } : {}),
  };
}

export function makeA18HomeProfile(manifest: Manifest, code = "测试甲", patch: Record<string, any> = {}) {
  return {
    schema: PROFILE_FORMAT,
    code,
    stage: "18–39 岁",
    age: "a18",
    venue: "home",
    product: "18-39岁-居家版",
    birth: "1995-05",
    body: "不记",
    timezone: "Asia/Shanghai",
    startDate: "2026-11-02",
    segments: [{ n: 1, type: "标准", week: 1, start: "2026-11-02", product: "18-39岁-居家版" }],
    screening: screeningAllNo(manifest, "a18", "2026-11-02", false),
    conditions: { 高血压: false, 没地方跳: false },
    choices: ["table-row"],
    progress: {},
    progressLog: [],
    ...patch,
  };
}

export function makeA13Profile(manifest: Manifest, code = "测试青", patch: Record<string, any> = {}) {
  return {
    schema: PROFILE_FORMAT,
    code,
    stage: "初中",
    age: "a13",
    venue: "bw",
    product: "13-17岁-纯徒手版",
    school: { stage: "初中", entry: 2025 },
    timezone: "Asia/Shanghai",
    startDate: "2026-11-02",
    segments: [{ n: 1, type: "标准", week: 1, start: "2026-11-02", product: "13-17岁-纯徒手版" }],
    screening: screeningAllNo(manifest, "a13", "2026-11-02", false),
    conditions: { 家长在旁边: true },
    choices: ["table-row"],
    progress: {},
    progressLog: [],
    ...patch,
  };
}

export function makeA65Profile(manifest: Manifest, code = "测试长", patch: Record<string, any> = {}) {
  return {
    schema: PROFILE_FORMAT,
    code,
    stage: "65 岁以上",
    age: "a65",
    venue: "chair",
    product: "65岁以上-椅子辅助版",
    birth: "1956-05",
    habitBase: { 散步: 20 },
    timezone: "Asia/Shanghai",
    startDate: "2026-11-02",
    segments: [{ n: 1, type: "标准", week: 1, start: "2026-11-02", product: "65岁以上-椅子辅助版" }],
    screening: screeningAllNo(manifest, "a65", "2026-11-02", true),
    conditions: { 家里没有别人: false },
    progress: {},
    progressLog: [],
    ...patch,
  };
}

export function makeA06Profile(manifest: Manifest, code = "测试童", patch: Record<string, any> = {}) {
  return {
    schema: PROFILE_FORMAT,
    code,
    stage: "小学",
    age: "a06",
    venue: "play",
    product: "6-12岁-户外与游戏版（家长版）",
    school: { stage: "小学", entry: 2023 },
    timezone: "Asia/Shanghai",
    startDate: "2026-11-02",
    segments: [{ n: 1, type: "标准", week: 1, start: "2026-11-02", product: "6-12岁-户外与游戏版（家长版）" }],
    screening: screeningAllNo(manifest, "a06", "2026-11-02", false),
    ...patch,
  };
}

/**
 * 阶段 9：新手第一段第 1 周是培训期，掌握了才进第 2 周。测试推周以前先交一份全是"是"的掌握评估（四项照模板这一家族的）。
 */
export async function passTrainingWeek(srv: TestServerHandle, cookie: string, profileId: string, start: string, segment = 1, extra: Record<string, unknown> = {}) {
  const res = await srv.req(`/api/profiles/${profileId}/assessments`, {
    method: "POST",
    cookie,
    csrf: true,
    origin: "http://localhost",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      record: {
        schema: ASSESS_FORMAT,
        date: new Date(Date.parse(`${start}T00:00:00Z`) + 6 * 86_400_000).toISOString().slice(0, 10),
        kind: "培训",
        segment,
        start,
        tests: ["covered", "breath", "form", "force"].map((id) => ({ id, value: 1 })),
        ...extra,
      },
    }),
  });
  if (res.status !== 201) throw new Error(`掌握评估没交上：${res.status} ${await res.text()}`);
  return res.json();
}

/** 已有两项确认的 18–39 岁居家合成空档，按网页流程在原开始日完成入门。 */
export async function completeA18HomeEntryFixture(srv: TestServerHandle, cookie: string, id: string) {
  const info = await srv.req(`/api/profiles/${id}/entry-preparation`, { cookie });
  const old = await info.json();
  if (!info.ok || !old.eligible || old.repair) throw new Error("合成档案不符合当日入门条件 " + JSON.stringify(old));
  const gate = { ...old.gate, noticeAccepted: true };
  const prepare = async (action: string, extra: Record<string, unknown> = {}) => {
    const res = await srv.req("/api/intake/prepare", {
      method: "POST", cookie, csrf: true, origin: "http://localhost", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        action, repairId: id, repairVersion: old.version, isManaged: old.isManaged, memberUserId: old.memberUserId,
        asOf: old.today, input: old.input, gate, ...extra,
      }),
    });
    if (res.status !== 200) throw new Error(`合成档案入门 ${action} 失败 ${res.status} ${await res.text()}`);
    return res.json();
  };
  const checked = await prepare("check");
  if (!checked.gate.needsTest) throw new Error("居家样例未要求入门测试");
  gate.dayChecked = true;
  const opened = await prepare("open", { ticket: checked.ticket });
  const initialAssessment = { kind: "入门", date: old.today, base: 0, tests: [{ id: "pushup-test", level: 2, value: 8 }] };
  const started = await prepare("start", { ticket: opened.ticket, initialAssessment });
  if (started.id !== id) throw new Error("未在原合成档案完成入门");
}

/** 合成测试数据专用，不在旧接口伪造评估。走与向导相同的确认、前提、实测和开始流程。 */
export async function openAdultFixture(call: (path:string,method:string,body?:unknown)=>Promise<TestResponse>,
  input:Record<string,any>, options:Record<string,any>={}) {
  const age=input.answers.stage==="40–64 岁"?"a40":"a18";
  const product=input.answers.product+(input.answers.direct?"（稳定期）":"");
  const {isManaged=false,memberUserId,memberVerified}=options;
  const identity={age,code:input.code,timezone:input.timezone,isManaged,memberUserId};
  const receipts:Record<string,string>={},consents=[];
  for (const kind of ["健康信息","风险告知"]) {
    const q=new URLSearchParams({kind,age,product,audience:"本人",preparation:"1"});
    const {notice}=await (await call("/api/consents/notice?"+q,"GET")).json();
    const consent={kind,by:"本人",inPerson:isManaged,seenVersion:notice.version};
    const r=await call("/api/intake/receipt","POST",{...identity,consent,product,health:receipts.health});
    if(!r.ok) throw new Error(JSON.stringify(await r.json()));
    receipts[kind==="健康信息"?"health":"risk"]=(await r.json()).receipt;
    consents.push(consent);
  }
  const root="/api/intake/prepare";
  const payload={input,consents,receipts,isManaged,memberUserId,memberVerified,asOf:input.startDate,
    gate:{...(age==="a40"?{prereqs:{checkup:true,bpOk:true},checkupReady:true}:{}),
      ...(Object.values(input.answers.screening).includes("是")?{opinions:{screening:input.doctorDate}}:{})}};
  const check=await (await call(root,"POST",{...payload,action:"check"})).json();
  if(!check.gate) throw new Error("合成建档核对失败 "+JSON.stringify(check));
  const gate={...payload.gate,dayChecked:check.gate.needsTest};
  const opened=await (await call(root,"POST",{...payload,gate,ticket:check.ticket,action:"open"})).json();
  if(!opened.form) throw new Error("合成评估未开放 "+JSON.stringify(opened));
  return {form:opened.form,create:(initialAssessment:unknown,weightDate?:string)=>
    call(root,"POST",{...payload,gate,initialAssessment,weightDate,ticket:opened.ticket,action:"start"})};
}

async function createAdultFixture(req: TestServerHandle["req"],init: ReqInit,fixture:Record<string,any>) {
  const p=fixture.profile,first=p.segments[0],{conclusion:_,...record}=fixture.initialAssessment;
  const call=(path:string,method:string,body?:unknown)=>req(path,{...init,method,body:body?JSON.stringify(body):undefined});
  const {create}=await openAdultFixture(call,{
    code:p.code,timezone:p.timezone,birth:p.birth,body:p.body,startDate:p.startDate,
    choices:p.venue==="gym"?[]:p.choices,focus:p.focus?.areas,training:first.training,
    answers:{stage:p.stage,product:p.product.replace("（稳定期）",""),direct:first.phase==="稳定",venue:p.venue,
      conditions:p.conditions,screening:Object.fromEntries(p.screening.answers.map((a:any)=>[a.item,a.answer]))}
  },fixture);
  return create(record);
}
