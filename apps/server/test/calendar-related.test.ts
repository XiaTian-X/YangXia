import { afterEach, describe, expect, it } from "vitest";
import { ASSESS_FORMAT } from "@yangxia/course-core";
import type { CalendarEntry, ScheduleResponse } from "../src/api/contracts.ts";
import { createTestServer, extractSessionCookie, makeA13Profile, makeA18HomeProfile, TEST_SETUP_CODE, type TestServerHandle } from "./helpers.ts";

let server: TestServerHandle;
afterEach(() => server?.cleanup());

const saturday = "2026-11-07", sunday = "2026-11-08", monday = "2026-11-09";
const lesson = (date: string, day: string): CalendarEntry => ({ date, day, kind: "formal", start: "15:00", end: "18:00" });
const sundayD = lesson(sunday, "D"), mondayA = lesson(monday, "A");

async function setup(start: string, teen = false) {
  const s = server = await createTestServer({
    now: new Date(start + "T03:00:00Z"),
    customReloadLoader: async () => {
      const snapshot = server.ctx.templates.current();
      const rules = structuredClone(snapshot.rules!);
      const spec = rules.readiness!.byProduct["13-17岁-纯徒手版"];
      spec.questions = spec.questions.filter(q => q.id !== "hit-head");
      return { ...snapshot, rules, templateHash: "old-teen" };
    },
  });
  const headers = { "Content-Type": "application/json" };
  const cookie = extractSessionCookie(await s.req("/api/setup/init", {
    method: "POST", headers, body: JSON.stringify({ username: "admin", password: "AdminPassword123", setupCode: TEST_SETUP_CODE }),
  }));
  async function request(url: string, body?: unknown, status = 200, method = body ? "POST" : "GET") {
    const res = await s.req(url, { method, cookie, headers, csrf: true, origin: "http://localhost", prepareAdultFixture: true,
      body: JSON.stringify(body) });
    const json = await res.json();
    expect(res.status, url + " " + JSON.stringify(json).slice(0, 300)).toBe(status);
    return json;
  }
  if (!teen) await request("/api/admin/settings", { items: [
    { key: "agent.provider", value: "openai-compatible" }, { key: "agent.model", value: "test-model" },
    { key: "agent.baseUrl", value: "http://127.0.0.1:11434/v1" }, { key: "agent.apiKey", value: "test-only" },
    { key: "agent.providerRegion", value: "本机" },
  ] }, 200, "PATCH");
  const { manifest } = s.ctx.templates.current();
  const profile = teen ? makeA13Profile(manifest) : makeA18HomeProfile(manifest, "周末样例", { startDate: start });
  const { id } = await request("/api/profiles", {
    profile, isManaged: teen, initialAssessment: { schema: ASSESS_FORMAT, date: start, kind: "入门", base: 0,
      tests: teen ? [] : [{ id: "pushup-test", level: 2, value: 8 }], conclusion: {} },
  }, 201);
  if (!teen) s.setNow(new Date(saturday + "T10:01:00Z"));
  const path = "/api/profiles/" + id;
  const read = (): Promise<ScheduleResponse> => request(path + "/schedule");
  const send = async (params: object, status = 200, endpoint = "/calendar") => {
    const { date, templateHash, version } = await read();
    return request(path + endpoint, { date, templateHash, expectedVersion: version, ...params }, status);
  };
  return { read, send, reload: () => request("/api/admin/templates/reload", {}),
    oldIdentity: async (suffix: string, body?: object) => {
      const reply = await s.req(path + suffix, { method: body ? "POST" : "GET", cookie, csrf: true,
        headers: { ...headers, "X-YangXia-Grant": "outdated" }, origin: "http://localhost", body: JSON.stringify(body) });
      expect(reply.status).toBe(409);
      expect((await reply.json()).code).toBe("GRANT_CHANGED");
    } };
}

describe("周历改期与撤回", { timeout: 30_000 }, () => {
  it("换绑前网页不能读取日历，也不能按旧授权按日或无日期发布", async () => {
    const { read, oldIdentity } = await setup("2026-11-02");
    const before = await read();
    const base = { date: before.date, expectedVersion: before.version, templateHash: before.templateHash };
    await oldIdentity("/schedule");
    await oldIdentity("/calendar", { ...base, action: "publish", entries: [sundayD] });
    await oldIdentity("/courses/publish", { ...base, week: 1, day: "D" });
    expect((await read()).version).toBe(before.version);
  });

  it("更新模板后旧发布和另存的草稿分别可查，按日重发返回实际批次和分课", async () => {
    const { read, send, reload } = await setup("2026-11-02");
    const review = { action: "publish", entries: [sundayD], pilotRevision: 1 };
    const draft = { ...sundayD, start: "14:00" };
    const original = await send(review);
    await send({ action: "save", entries: [draft] });
    await reload();
    const old = (await read()).calendar!;
    expect(old).toMatchObject({
      published: [], drafts: [draft], savedDraftDates: [sunday], outdatedDraftDates: [sunday],
      staleDates: [sunday], stalePublished: [{ ...sundayD, ...original.publication.entries[0] }],
    });
    expect(old.stalePublished![0]).not.toHaveProperty("_activityOwner");
    const res = await send({ ...review, entries: [draft], confirmReplace: true });
    const current = await read();
    const [row] = current.calendar!.published;
    expect(row.batchId).not.toBe(original.publication.entries[0].batchId);
    expect(res.publication.entries).toEqual([{ id: row.id, date: sunday, batchId: row.batchId }]);
    expect(res.publication.courses).toHaveLength(current.activeCourses.length);
    for (const { id, batchId, snapshotHash } of current.activeCourses)
      expect(res.publication.courses).toContainEqual({ id, batchId, snapshotHash });
    expect(current.calendar).toMatchObject({ stalePublished: [], staleDates: [], drafts: [] });
  });

  it.each([true, false])("同一训练周跨周一，单日发布、模型候选都要核对另一天（先排周一 %s）", async firstMonday => {
    const { read, send } = await setup("2026-11-04");
    const [first, second] = firstMonday ? [mondayA, sundayD] : [sundayD, mondayA];
    const publish = { action: "publish", pilotRevision: 1 };
    await send({ ...publish, entries: [first] });
    const before = await read();
    expect(before.calendar!.suggestions).not.toContainEqual(expect.objectContaining({ date: second.date }));
    const release = await send({ ...publish, entries: [second] }, 422);
    const model = await send({ entries: [second], preferences: ["主课早点结束"], holds: [],
      alternate: { date: second.date, start: "14:00", end: "17:00" } }, 422, "/schedule/model/prepare");
    for (const result of [release, model]) expect(result.message).toMatch(/2026-11-08.*2026-11-09.*需要间隔.*空日.*跳过/);
    const after = await read();
    expect(after.version).toBe(before.version);
    expect(after.calendar!.published).toEqual(before.calendar!.published);
  });

  it("未放行的周一只能存意向，不能挡本周日单独发布，建议也不让两天连排", async () => {
    const { read, send } = await setup("2026-11-02");
    const suggestsMonday = async () => (await read()).calendar!.suggestions.some(e => e.date === monday);
    expect(await suggestsMonday()).toBe(true);
    await send({ action: "save", entries: [mondayA] });
    await send({ action: "publish", entries: [sundayD], pilotRevision: 1 });
    expect(await suggestsMonday()).toBe(false);
    await send({ action: "publish", entries: [mondayA] }, 422);
    const { calendar } = await read();
    expect(calendar!.drafts).toEqual([mondayA]);
    expect(calendar!.published).toMatchObject([sundayD]);
  });

  it("旧青少年规则只撤同日的旧发布，不丢失另存草稿，仍能暂停", async () => {
    const { read, send, reload } = await setup("2026-11-02", true);
    const entry = lesson("2026-11-03", "A");
    const draft = { ...lesson(entry.date, "B"), start: "14:00" };
    await send({ action: "publish", entries: [entry] });
    await send({ action: "save", entries: [draft] });
    await reload();
    const old = (await read()).calendar!;
    expect(old).toMatchObject({ suggestions: [], withdrawableDates: [entry.date], published: [], drafts: [draft] });
    for (const action of ["save", "publish"]) {
      expect((await send({ action, entries: [entry] }, 422)).message).toContain("更新配套模板");
    }
    await send({ action: "publish", entries: [{ date: saturday, kind: "empty" }] }, 422);
    await send({ action: "publish", entries: [{ date: entry.date, kind: "empty" }], confirmReplace: true });
    expect((await read()).calendar).toMatchObject({ withdrawableDates: [], clearedDates: [entry.date], drafts: [draft] });
    expect(old.savedDraftDates).toEqual([draft.date]);
    expect(old.notes.join()).toMatch(/2026-11-03.*15:00.*A 日/);
    await send({ action: "pause" });
    expect((await read()).calendar).toMatchObject({ paused: true, drafts: [draft] });
  });
});
