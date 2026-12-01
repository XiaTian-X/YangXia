// v4 阶段 9（9c）：培训期的课估算超过上限时一天拆成几部分；服务端迁移 4 让一天的几部分各一条课程记录，一次发布（决定 8 A）。
// 走法：新手建档（第 1 周是培训期）→ 第 1 周三遍都没掌握（掌握评估全否、复盘重来）→ 照规则进第 2、3 周 → 发布第 3 周会拆的那一天。
import { afterEach, describe, expect, it } from "vitest";
import { ASSESS_FORMAT, buildReviewRecord, DECLARATION, fieldVisible, type ReviewForm } from "@yangxia/course-core";
import { invalidateCourseDayInTx } from "../src/domain/profile-ops.ts";
import { createTestServer, makeA18HomeProfile, TEST_SETUP_CODE, type TestServerHandle } from "./helpers.ts";

let srv: TestServerHandle | null = null;
afterEach(() => {
  srv?.cleanup();
  srv = null;
});

const day = (n: number) => new Date(Date.UTC(2026, 10, 2 + n)).toISOString().slice(0, 10);

async function setup() {
  const s = await createTestServer({ now: new Date("2026-11-02T03:00:00.000Z") });
  const res = await s.req("/api/setup/init", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ username: "admin", password: "AdminPassword123", setupCode: TEST_SETUP_CODE }),
  });
  let cookie = (res.headers.get("set-cookie") ?? "").split(";")[0];
  const relogin = async () => {
    const r = await s.req("/api/auth/login", {
      method: "POST",
      origin: "http://localhost",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username: "admin", password: "AdminPassword123" }),
    });
    cookie = (r.headers.get("set-cookie") ?? "").split(";")[0];
  };
  const call = async (path: string, method = "GET", body?: unknown) =>
    s.req(path, {
      method,
      cookie,
      csrf: method !== "GET",
      origin: "http://localhost",
      ...(body !== undefined ? { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) } : {}),
    });
  return { s, call, relogin };
}

function fill(form: { sections: { fields: any[] }[] }, values: Record<string, unknown>): Record<string, unknown> {
  const out = { ...values };
  for (const f of form.sections.flatMap((x) => x.fields)) {
    if (!f.required || f.readonly || out[f.key] !== undefined || !fieldVisible(f, out)) continue;
    const inp = f.input as { type: string; min?: number; options?: { value: unknown }[] };
    out[f.key] = f.key.startsWith("habits.") ? 5 : inp.type === "yesno" ? false : inp.type === "enum" ? inp.options![0].value : inp.min ?? 0;
  }
  return out;
}

describe("培训期的课拆成几部分：一天的几部分一次发布", () => {
  it("第 1 周三遍没掌握 → 第 3 周保留讲解、估算超过上限的那天拆成几部分，每部分一条课程记录；重新发布整天一起换掉", async () => {
    const { s, call, relogin } = await setup();
    srv = s;
    const manifest = s.ctx.templates.current().manifest;
    if (!(s.ctx.templates.current().rules as Record<string, any>)?.training) return; // 离线样例模板没有培训期
    const created = await call("/api/profiles", "POST", {
      profile: makeA18HomeProfile(manifest, "拆分甲"),
      initialAssessment: { schema: ASSESS_FORMAT, date: day(0), kind: "入门", base: 0, tests: [{ id: "pushup-test", level: 2, value: 8 }], conclusion: {} },
    });
    expect(created.status).toBe(201);
    const pid = (await created.json()).id as string;
    const detail0 = await (await call(`/api/profiles/${pid}`)).json();
    expect(detail0.profile.segments[0].training).toBe(true);

    const review = async (start: string, week: number, next: "advance" | "repeat") => {
      const rf = (await (await call(`/api/profiles/${pid}/reviews/form`, "POST", { symptoms: false })).json()).form as ReviewForm;
      const r = await call(`/api/profiles/${pid}/reviews`, "POST", {
        startDate: start, week, reviewJson: buildReviewRecord(rf, fill(rf, { trainings: 3, symptoms: false })), reviewMd: `${DECLARATION}\n\n第 ${week} 周`, next,
      });
      expect(r.status, await r.clone().text()).toBe(201);
    };
    // 第 1 周练三遍，每遍周末的掌握评估都没掌握
    for (let k = 0; k < 3; k++) {
      s.setNow(new Date(`${day(7 * k + 6)}T10:00:00.000Z`));
      await relogin();
      const a = await call(`/api/profiles/${pid}/assessments`, "POST", {
        record: { schema: ASSESS_FORMAT, date: day(7 * k + 6), kind: "培训", segment: 1, start: day(7 * k), tests: ["covered", "breath", "form", "force"].map((id) => ({ id, value: 0 })) },
      });
      expect(a.status, await a.clone().text()).toBe(201);
      await review(day(7 * k), 1, k < 2 ? "repeat" : "advance");
    }
    s.setNow(new Date(`${day(27)}T10:00:00.000Z`));
    await relogin();
    await review(day(21), 2, "advance");
    s.setNow(new Date(`${day(29)}T02:00:00.000Z`));
    await relogin();
    const detail = await (await call(`/api/profiles/${pid}`)).json();
    expect(detail.profile.segments.at(-1)).toMatchObject({ week: 3, start: day(28) });

    // 找第 3 周拆了的那一天发布
    let published: any = null;
    for (const d of ["A", "B", "C", "D"]) {
      const r = await call(`/api/profiles/${pid}/courses/publish`, "POST", { week: 3, day: d });
      if (r.status !== 201) continue;
      const body = await r.json();
      if (body.parts.length > 1) { published = { day: d, body }; break; }
    }
    expect(published, "第 3 周要有一天拆成几部分").toBeTruthy();
    const parts = published.body.parts as { id: string; envelope: any }[];
    parts.forEach((p, i) => {
      expect(p.envelope.course.coaching.part).toEqual({ n: i + 1, of: parts.length });
      expect(p.envelope.course.coaching.training).toBe(true);
    });
    const rows = s.ctx.getDb().prepare("SELECT part, parts, status, course_id, legacy_path FROM courses WHERE profile_id = ? AND week = 3 AND day = ? ORDER BY part").all(pid, published.day) as any[];
    expect(rows.map((r) => [r.part, r.parts, r.status])).toEqual(parts.map((_, i) => [i + 1, parts.length, "active"]));
    expect(new Set(rows.map((r) => r.course_id)).size).toBe(parts.length);
    expect(rows[0].legacy_path).toMatch(/-第1部分\.json$/);
    // 重新发布：整天几部分一起换掉
    const again = await call(`/api/profiles/${pid}/courses/publish`, "POST", { week: 3, day: published.day });
    expect(again.status).toBe(201);
    const after = s.ctx.getDb().prepare("SELECT status, COUNT(*) AS n FROM courses WHERE profile_id = ? AND week = 3 AND day = ? GROUP BY status").all(pid, published.day) as any[];
    expect(Object.fromEntries(after.map((r) => [r.status, r.n]))).toEqual({ active: parts.length, superseded: parts.length });

    // 排课页：每天的估算和拆分预览照导出算，发布了的课带第几部分；手机 today 也带
    const sched = await (await call(`/api/profiles/${pid}/schedule`)).json();
    expect(sched.dayPreview[published.day].parts).toHaveLength(parts.length);
    expect(sched.dayPreview[published.day].training).toBe(true);
    const mine = sched.activeCourses.filter((c: any) => c.day === published.day);
    expect(mine.map((c: any) => [c.part, c.parts]).sort()).toEqual(parts.map((_, i) => [i + 1, parts.length]));
    // 照成品做的几项照原顺序分到对应的那一部分：每一项只出现在一部分里
    const follows = mine.flatMap((c: any) => c.envelope.follow.map((f: any) => f.name));
    expect(new Set(follows).size).toBe(follows.length);
    // 手机 today：课程带第几部分；档案带"保留培训期提示"（第 1 周练满 3 遍没掌握）
    const today = await (await call(`/api/mobile/today?profileId=${pid}`)).json();
    expect(today.profile.training).toMatchObject({ week: 3, afterMax: true, attempt: 3 });
    expect(today.activeCourses.filter((c: any) => c.day === published.day).map((c: any) => c.part).sort()).toEqual(parts.map((_, i) => i + 1));
    // 作废其中一部分：整天几部分一起作废
    const inv = await call(`/api/profiles/${pid}/courses/${mine[0].id}/invalidate`, "POST", { reason: "换一天练" });
    expect(inv.status).toBe(200);
    expect((await inv.json()).ids).toHaveLength(parts.length);
    const left = s.ctx.getDb().prepare("SELECT COUNT(*) AS n FROM courses WHERE profile_id = ? AND week = 3 AND day = ? AND status = 'active'").get(pid, published.day) as any;
    expect(left.n).toBe(0);
    // 手机"今天"的作废列表写明第几部分（不显示成几条同名的"第 3 周 X 日"）
    const today2 = await (await call(`/api/mobile/today?profileId=${pid}`)).json();
    const gone = today2.invalidatedCourses.filter((c: any) => c.week === 3 && c.day === published.day);
    expect(gone.map((c: any) => [c.part, c.parts]).sort()).toEqual(parts.map((_, i) => [i + 1, parts.length]));
    // 自动作废（模板改动、找级）只命中其中一部分时，整天几部分一起作废
    const re = await call(`/api/profiles/${pid}/courses/publish`, "POST", { week: 3, day: published.day });
    expect(re.status).toBe(201);
    const rows2 = s.ctx.getDb().prepare("SELECT id FROM courses WHERE profile_id = ? AND week = 3 AND day = ? AND status = 'active' ORDER BY part").all(pid, published.day) as any[];
    expect(rows2).toHaveLength(parts.length);
    const db = s.ctx.getDb();
    db.exec("BEGIN IMMEDIATE");
    const hit = invalidateCourseDayInTx(db, pid, rows2[rows2.length - 1].id, "模板改了第 2 部分的动作", new Date().toISOString());
    db.exec("COMMIT");
    expect(hit).toHaveLength(parts.length);
    expect((db.prepare("SELECT COUNT(*) AS n FROM courses WHERE profile_id = ? AND week = 3 AND day = ? AND status = 'active'").get(pid, published.day) as any).n).toBe(0);
    // 培训期截止点只由服务端写：改档案时带上别的日期，照旧保留原值
    const before = (await (await call(`/api/profiles/${pid}`)).json()).profile.trainingSince;
    const patched = await call(`/api/profiles/${pid}`, "PATCH", { patch: { trainingSince: day(60) } });
    expect(patched.status, await patched.clone().text()).toBe(200);
    expect((await (await call(`/api/profiles/${pid}`)).json()).profile.trainingSince).toBe(before);
  });
});
