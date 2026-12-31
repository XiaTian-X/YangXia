import { expect, test, type Page } from "@playwright/test";
import { ASSESS_FORMAT } from "@yangxia/course-core";
import type { ScheduleCheckResponse, ScheduleResponse } from "../src/types.ts";
import { createByApi } from "./wizard.ts";
import { api } from "./api.ts";
import { startLiveTestServer } from "./server.ts";

type Server = Awaited<ReturnType<typeof startLiveTestServer>>;
const password = "AdminPass123!";
const button = (page: Page, name: string) => page.getByRole("button", { name, exact: true });
const startDate = "2026-12-16";
const day = "2026-12-24";
const walk = (page: Page) => page.getByLabel(/散步：这一周达标几天/);
const mind = (page: Page) => page.getByLabel(/冥想：这一周达标几天/);
const symptoms = (page: Page) => page.getByRole("group", { name: "有没有疼痛、头晕、胸闷" });

async function fixture(page: Page, srv: Server, saved = true, today = "2026-12-23", second = false) {
  srv.setNow(new Date(startDate + "T03:00Z"));
  await page.goto(srv.baseUrl);
  await page.locator('input[name="setupCode"]').fill(srv.setupCode);
  await page.locator('input[name="password"]').fill(password);
  await page.locator('input[name="confirmPassword"]').fill(password);
  await button(page, "创建管理员并进入").click();
  await expect(page.getByRole("heading", { name: "尚未建立或选择档案" })).toBeVisible();
  const answers = { stage: "18–39 岁", venue: "home", product: "18-39岁-居家版" };
  const intake = await api(page, "/api/intake/form", answers);
  const screening = Object.fromEntries((intake.form.screening.items as string[]).map(key => [key, "否"]));
  const create = (code: string, isManaged: boolean) => createByApi(page, api, "/api/profiles/from-intake", {
    isManaged,
    input: { answers: { ...answers, screening, conditions: { 高血压: false } }, startDate, timezone: "Asia/Shanghai",
      wake: "07:00", code, birth: "1995-05", body: "不记", choices: ["table-row"] },
    initialAssessment: { schema: ASSESS_FORMAT, date: startDate, kind: "入门", base: 2,
      tests: [{ id: "pushup-test", level: 2, value: 8 }] },
  });
  const created = await create("青禾", false);
  const other = second ? await create("小池", true) : undefined;
  const path = "/api/profiles/" + created.id;
  const read = () => api<ScheduleResponse>(page, path + "/schedule");
  async function at(date: string) {
    srv.setNow(new Date(date));
    await api(page, "/api/auth/login", { username: "admin", password, kind: "web" });
  }
  if (saved) {
    await at("2026-12-19T10:00Z");
    const { version, date, templateHash } = await read();
    await api(page, path + "/calendar", { action: "save", pilotRevision: 1, expectedVersion: version, date, templateHash,
      entries: [{ date: day, kind: "formal", day: "C", start: "18:30", end: "20:00" }] });
  }
  await at(today + "T04:00Z");
  await page.reload();
  if (second) await page.getByLabel("切换当前档案").selectOption(created.id);
  return { path, read, id: created.id, other: other?.id };
}

async function open(page: Page) {
  await button(page, "查看复盘条件").click();
  await expect(page.getByLabel("核对哪一周")).toHaveValue(startDate);
  await expect(page.getByRole("heading", { name: "第 1 段第 1 周复盘" })).toBeVisible();
}
async function complete(page: Page) {
  await symptoms(page).getByRole("button", { name: "没有" }).click();
  await walk(page).fill("4");
  await mind(page).fill("0");
  await page.getByRole("button", { name: /^进入第 2 周/ }).click();
}

test("周三起算，原周补答后回到周四草稿，只改这一天并明确发布和取课", async ({ page }) => {
  const srv = await startLiveTestServer();
  try {
    const { path, read } = await fixture(page, srv);
    await page.setViewportSize({ width: 320, height: 720 });
    const writes: string[] = [];
    page.on("request", req => {
      if (req.method() === "POST" && ["/reviews", "/calendar"].some(k => req.url().endsWith(path + k)))
        writes.push(req.postDataJSON().action || req.postDataJSON().next);
    });
    await open(page);
    await expect(page.getByText(/尚未取到这周的练习记录/)).toBeVisible();
    await expect(symptoms(page).locator('[aria-pressed="true"]')).toHaveCount(0);
    await expect(walk(page)).toHaveValue("");
    await expect(page.locator(".next-opt[aria-pressed=true]")).toHaveCount(0);
    await button(page, "去第一项未填").click();
    await expect(symptoms(page).getByRole("button").first()).toBeFocused();
    await complete(page);
    await walk(page).fill("8");
    await expect(button(page, "保存并进入第 2 周")).toBeDisabled();
    await button(page, "去第一项未填").click();
    await expect(walk(page)).toBeFocused();
    await walk(page).fill("4");
    await button(page, "保存并进入第 2 周").evaluate(e => { (e as HTMLButtonElement).click(); (e as HTMLButtonElement).click(); });
    await expect(page.getByRole("heading", { name: "第 1 周复盘已保存" })).toBeVisible();
    await expect(page.locator(".review-receipt")).toContainText("进入第 2 周 · 2026-12-23 至 2026-12-29");
    await expect(page.getByRole("heading", { name: /第 2 周复盘/ })).toHaveCount(0);
    await button(page, "核对 12/24 的草稿").click();
    await expect(page.getByLabel("背部与手臂开始时间")).toHaveValue("18:30");
    await page.getByLabel("背部与手臂开始时间").fill("19:00");
    await page.getByLabel("背部与手臂结束时间").fill("20:30");
    await button(page, "按日发布").click();
    const preview = page.getByRole("region", { name: "核对调整" });
    await expect(preview).toContainText("青禾");
    await expect(preview).toContainText("19:00");
    await expect(button(page, "确认发布 12/24")).toBeDisabled();
    expect(writes).toEqual(["advance"]);
    await page.getByRole("checkbox", { name: /已核对差异/ }).check();
    await button(page, "确认发布 12/24").click();
    await expect(page.getByText(/手机是否已取到课程/)).toBeVisible();
    expect(writes).toEqual(["advance", "publish"]);
    const current = await read();
    expect(current.calendar?.published).toEqual([expect.objectContaining({ date: day, day: "C", start: "19:00", end: "20:30" })]);
    expect(current.calendar?.drafts).toEqual([]);
    expect(current.calendar?.weekStart).toBe("2026-12-23");
    expect(current.calendar?.through).toBe("2026-12-27");
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBeTruthy();
  } finally { await srv.close(); }
});

test("不适改答撤销推进，保留习惯填写，重练只提示核对限制", async ({ page }) => {
  const srv = await startLiveTestServer();
  try {
    const { read } = await fixture(page, srv);
    await open(page);
    await complete(page);
    await symptoms(page).getByRole("button", { name: "有", exact: true }).click();
    await expect(page.getByRole("button", { name: /^进入第 2 周/ })).toBeDisabled();
    await expect(page.locator(".next-opt[aria-pressed=true]")).toHaveCount(0);
    await expect(walk(page)).toHaveValue("4");
    await page.getByRole("button", { name: /重练第 1 周/ }).click();
    await button(page, "保存并重练第 1 周").click();
    await expect(button(page, "查看剩余限制")).toBeVisible();
    await expect(button(page, "核对 12/24 的草稿")).toHaveCount(0);
    const state = await read();
    expect(state.currentSegment?.week).toBe(1);
    expect(state.calendar?.weekStart).toBe("2026-12-23");
    expect(state.calendar?.published).toEqual([]);
  } finally { await srv.close(); }
});

test("保存响应丢失只读原周，匹配后无草稿可选择下一练，未选择前不填课", async ({ page }) => {
  const srv = await startLiveTestServer();
  try {
    const { read } = await fixture(page, srv, false);
    await page.setViewportSize({ width: 320, height: 720 });
    await open(page);
    await complete(page);
    let writes = 0;
    await page.route("**/api/profiles/*/reviews", async route => {
      writes++;
      const response = await route.fetch();
      expect(response.ok()).toBeTruthy();
      await route.abort();
    });
    await button(page, "保存并进入第 2 周").click();
    await expect(button(page, "保存并进入第 2 周")).toBeDisabled();
    await expect(button(page, "重新核对原周")).toBeInViewport({ ratio: 1 });
    await button(page, "重新核对原周").click();
    await button(page, "安排下一练").click();
    const suggestion = page.getByRole("region", { name: "安排下一练" });
    await expect(suggestion).toContainText("2026-12-24");
    await expect(suggestion).toContainText("背部与手臂");
    await button(page, "将建议加入预览").click();
    await expect(page.getByLabel("背部与手臂开始时间")).toHaveValue("");
    expect(writes).toBe(1);
    expect((await read()).calendar?.published).toEqual([]);
    expect((await read()).calendar?.drafts).toEqual([]);
  } finally { await srv.close(); }
});

test("只存原周不升级，重开后不足一组动作资料时定位真实缺项", async ({ page }) => {
  const srv = await startLiveTestServer();
  try {
    const { read } = await fixture(page, srv);
    await open(page);
    await complete(page);
    await page.getByRole("button", { name: /暂不安排下一周/ }).click();
    await page.getByText("动作表现和复盘正文 · 选填").click();
    const spare = page.locator('[data-review-field$=".spare"] input').first();
    await spare.fill("0");
    await page.getByText("动作表现和复盘正文 · 选填").click();
    await expect(button(page, "只保存本周复盘")).toBeDisabled();
    await button(page, "去第一项未填").click();
    await expect(page.locator('[data-review-field$=".allAtTop"] button').first()).toBeFocused();
    await spare.clear();
    await button(page, "只保存本周复盘").click();
    await expect(page.getByText(/暂未推进训练周/)).toBeVisible();
    expect((await read()).calendar?.weekStart).toBe(startDate);
    await button(page, "查看原周记录").click();
    await expect(page.getByLabel("核对哪一周")).toHaveValue(startDate);
    await expect(walk(page)).toHaveValue("4");
    await expect(page.locator(".next-opt[aria-pressed=true]")).toHaveCount(0);
  } finally { await srv.close(); }
});

test("同周回读不是本次原文和结果时，不报成功、不重复提交或覆盖草稿", async ({ page }) => {
  const srv = await startLiveTestServer();
  try {
    const { path } = await fixture(page, srv);
    await open(page);
    await complete(page);
    let writes = 0;
    page.on("request", req => { if (req.url().endsWith(path + "/reviews")) writes++; });
    let fault = true;
    await page.route("**/api/profiles/*/reviews/form", async route => {
      const response = await route.fetch();
      const form = await response.json();
      if (fault && form.saved) form.saved.md += "另一次更正";
      await route.fulfill({ response, json: form });
    });
    await button(page, "保存并进入第 2 周").click();
    await expect(page.getByText(/原周内容、版本或后续周次/)).toBeVisible();
    await expect(button(page, "核对 12/24 的草稿")).toHaveCount(0);
    await expect(walk(page)).toHaveValue("4");
    await expect(button(page, "保存并进入第 2 周")).toBeDisabled();
    fault = false;
    await button(page, "重新核对原周").click();
    await expect(button(page, "核对 12/24 的草稿")).toBeVisible();
    const targets: string[] = [];
    await page.route("**/api/profiles/*/reviews/form", async route => {
      targets.push(route.request().postDataJSON().startDate);
      if (targets.length === 1) await route.abort();
      else await route.continue();
    });
    await button(page, "查看原周记录").click();
    const originalError = page.getByRole("alert").filter({ hasText: "未能读取 2026-12-16 起的复盘" });
    await expect(originalError).toBeVisible();
    await expect(originalError).toContainText("第 1 周复盘已保存。请重试「查看原周记录」");
    await expect(page.getByRole("heading", { name: "第 1 周复盘已保存" })).toBeVisible();
    await button(page, "查看原周记录").click();
    await expect(page.getByLabel("核对哪一周")).toHaveValue(startDate);
    expect(targets.slice(0, 2)).toEqual([startDate, startDate]);
    expect(writes).toBe(1);
  } finally { await srv.close(); }
});

test("周历改动未保存先询问，取消后仍在原日，复盘后已过期的草稿不移到今天", async ({ page }) => {
  const srv = await startLiveTestServer();
  try {
    await fixture(page, srv);
    await page.getByRole("button", { name: /^2026-12-24 / }).click();
    await page.getByLabel("背部与手臂开始时间").fill("19:00");
    let asked = false;
    page.once("dialog", async dialog => {
      asked = dialog.message().includes("先保存草稿");
      await dialog.dismiss();
    });
    await button(page, "查看复盘条件").click();
    expect(asked).toBeTruthy();
    await expect(page.getByLabel("背部与手臂开始时间")).toHaveValue("19:00");
    await button(page, "放弃当天修改").click();
    await open(page);
    await complete(page);
    await button(page, "保存并进入第 2 周").click();
    await expect(button(page, "核对 12/24 的草稿")).toBeVisible();
    await page.route("**/api/profiles/*/schedule", async route => {
      const response = await route.fetch();
      const data = await response.json();
      data.date = "2026-12-25";
      data.calendar.drafts = [];
      data.calendar.savedDraftDates = [];
      await route.fulfill({ response, json: data });
    });
    await button(page, "核对 12/24 的草稿").click();
    await expect(page.getByText(/2026-12-24 已过/)).toBeVisible();
    await expect(page.getByLabel("背部与手臂开始时间")).toHaveCount(0);
    await expect(button(page, "确认发布 12/24")).toHaveCount(0);
  } finally { await srv.close(); }
});

for (const result of ["retry", "stillMissing", "matchedOnExit"] as const) {
  const abandon = result !== "retry";
  test(result === "matchedOnExit" ? "结束核对最后一次读取已齐全，按真实回执显示已发布" :
    abandon ? "缺件重读可明确结束核对，不撤回或再次发布" : "前两次缺件仍保留原发布回执，第三次齐全才给同步入口", async ({ page }) => {
    const srv = await startLiveTestServer();
    try {
      const { path, read } = await fixture(page, srv);
      await open(page);
      await complete(page);
      await button(page, "保存并进入第 2 周").click();
      await button(page, "核对 12/24 的草稿").click();
      await button(page, "按日发布").click();
      let writes = 0, reads = 0;
      await page.route("**" + path + "/calendar", async route => {
        writes++;
        const response = await route.fetch();
        expect(response.ok()).toBeTruthy();
        await route.abort();
      });
      await page.route("**" + path + "/schedule", async route => {
        const response = await route.fetch();
        const data = await response.json();
        if (writes && (++reads <= 2 || result === "stillMissing")) data.activeCourses = [];
        await route.fulfill({ response, json: data });
      });
      await button(page, "确认发布 12/24").click();
      const retry = button(page, "重新读取并检查");
      for (let i = 1; i <= 2; i++) {
        await retry.click();
        await expect.poll(() => reads).toBe(i);
        await expect(retry).toBeEnabled();
        await expect(page.getByText(/重读后仍不能核实上一次发布/)).toBeVisible();
        await expect(page.getByText("已发布日期安排", { exact: true })).toHaveCount(0);
        await expect(button(page, "发布本周安排")).toBeDisabled();
      }
      if (abandon) {
        page.once("dialog", dialog => dialog.dismiss());
        await button(page, "结束本次核对").click();
        await expect(retry).toBeVisible();
        page.once("dialog", dialog => dialog.accept());
        await button(page, "结束本次核对").click();
        await expect(retry).toHaveCount(0);
        if (result === "stillMissing") {
          await expect(page.getByText("已发布日期安排", { exact: true })).toHaveCount(0);
          await expect(page.getByText(/已结束本次核对，仍未确认/)).toBeVisible();
        } else {
          await expect(page.getByText("已发布日期安排", { exact: true })).toBeVisible();
          await expect(page.getByText(/手机是否已取到课程/)).toBeVisible();
        }
        expect(reads).toBe(3);
        await expect(button(page, "暂停计划")).toBeEnabled();
      } else {
        await retry.click();
        await expect(page.getByText("已发布日期安排", { exact: true })).toBeVisible();
        await expect(page.getByText(/手机是否已取到课程/)).toBeVisible();
        await expect(retry).toHaveCount(0);
        expect(reads).toBe(3);
      }
      expect(writes).toBe(1);
      expect((await read()).calendar?.published).toHaveLength(1);
    } finally { await srv.close(); }
  });
}

test("普通交接写入后才跨日，回执只打开已到期的第 2 周复盘，不再推周或排课", async ({ page }) => {
  const srv = await startLiveTestServer();
  try {
    const { path, read } = await fixture(page, srv, false, "2026-12-29");
    await open(page);
    await complete(page);
    // 办理时普通下一周还覆盖今天。回读前跨日，已写入的原周和下一周仍保留。
    await page.route("**/api/profiles/*/reviews", async route => {
      const response = await route.fetch();
      expect(response.ok()).toBe(true);
      srv.setNow(new Date("2026-12-30T00:05Z"));
      await route.fulfill({ response });
    }, { times:1 });
    let writes = 0;
    page.on("request", req => { if (req.url().endsWith(path + "/reviews")) writes++; });
    await button(page, "保存并进入第 2 周").click();
    await expect(page.locator(".review-receipt")).toContainText("进入第 2 周 · 2026-12-23 至 2026-12-29");
    const state = await read();
    expect(state.date).toBe("2026-12-30");
    expect(state.calendar).toMatchObject({ weekStart: "2026-12-23", weekEnd: "2026-12-29" });
    const check = await api<ScheduleCheckResponse>(page, path + "/schedule/check", {
      expectedVersion: state.version, date: state.date, templateHash: state.templateHash, week: 2,
    });
    expect(check.items).toContainEqual(expect.objectContaining({ target: "review", start: "2026-12-23", code: "REVIEW_DUE" }));
    await expect(button(page, "打开第 2 周复盘")).toBeVisible();
    await expect(button(page, "安排下一练")).toHaveCount(0);
    await page.route("**/api/profiles/*/reviews/form", route => route.abort(), { times: 1 });
    await button(page, "打开第 2 周复盘").click();
    await expect(page.getByRole("alert").filter({ hasText: "2026-12-23" })).toContainText("第 1 周复盘已保存。请重试「打开第 2 周复盘」");
    expect(writes).toBe(1);
    await button(page, "打开第 2 周复盘").click();
    await expect(page.getByLabel("核对哪一周")).toHaveValue("2026-12-23");
    await expect(walk(page)).toHaveValue("");
    await expect(page.locator(".next-opt[aria-pressed=true]")).toHaveCount(0);
    expect((await read()).version).toBe(state.version);
    expect(writes).toBe(1);
  } finally { await srv.close(); }
});

test("次周已过才回来，旧复盘只保存原周，恢复时本人选择从今天进入第 2 周", async ({page}) => {
  const srv = await startLiveTestServer();
  try {
    const {read} = await fixture(page,srv,false,"2026-12-30");
    await button(page,"查看原周记录").click();
    await expect(page.getByRole("button",{name:/^进入第 2 周/})).toHaveCount(0);
    await expect(page.locator("#rv-tr")).toHaveValue("");
    await page.getByText(/看记录或补充实际次数/).click();
    await page.locator("#rv-tr").fill("1");
    await symptoms(page).getByRole("button",{name:"没有"}).click();
    await walk(page).fill("4");
    await mind(page).fill("0");
    await button(page,"只保存本周复盘").click();
    await expect(page.locator(".review-receipt")).toContainText("尚未创建新周");
    expect((await read()).calendar?.weekStart).toBe(startDate);
    await button(page,"去排课中心恢复训练").click();
    await button(page,"恢复训练").click();
    await expect(page.getByText(/正式训练 1 次/)).toBeVisible();
    await button(page,"没有遗漏").click();
    await button(page,"查看恢复安排").click();
    await expect(button(page,"保存并从今天重练")).toBeVisible();
    await expect(button(page,"保存并进入第 2 周")).toBeVisible();
    expect((await read()).calendar?.weekStart).toBe(startDate);
    await button(page,"保存并进入第 2 周").click();
    await expect(page.getByText(/已从 2026-12-30 恢复/)).toBeVisible();
    expect((await read()).calendar).toMatchObject({weekStart:"2026-12-30",weekEnd:"2027-01-05"});
  } finally { await srv.close(); }
});

test("训练次数收起后仍显示采用值，零次、手工补充与保存回读一致", async ({ page }) => {
  const srv = await startLiveTestServer();
  try {
    await fixture(page, srv);
    await open(page);
    const summary = page.locator("summary").filter({ hasText: "看记录或补充实际次数" });
    await expect(summary).toContainText("本次复盘记 0 次");
    await summary.click();
    await page.locator("#rv-tr").fill("3");
    await summary.click();
    await expect(summary).toContainText("本次复盘记 3 次");
    await complete(page);
    await button(page, "保存并进入第 2 周").click();
    await button(page, "查看原周记录").click();
    await expect(page.getByText(/原复盘记录训练 3 次/)).toBeVisible();
  } finally { await srv.close(); }
});

test("小屏从底部保存或预览更正被拒后，原因与下一步进入视口", async ({ page }) => {
  const srv = await startLiveTestServer();
  try {
    await fixture(page, srv);
    await page.setViewportSize({ width: 320, height: 720 });
    await open(page);
    await complete(page);
    const reject = (status: number) => page.route("**/api/profiles/*/reviews", route =>
      route.fulfill({ status, json: { message: "训练记录需要核对" } }), { times: 1 });
    await reject(422);
    await button(page, "保存并进入第 2 周").click();
    const error = page.getByRole("alert").filter({ hasText: "训练记录需要核对" });
    await expect(error).toBeInViewport({ ratio: 1 });
    await expect(error).toContainText("请核对填写");
    await expect(walk(page)).toHaveValue("4");
    await button(page, "保存并进入第 2 周").click();
    await button(page, "查看原周记录").click();
    await walk(page).fill("3");
    await reject(409);
    await button(page, "预览更正").click();
    await expect(error).toBeInViewport({ ratio: 1 });
    await expect(button(page, "重新读取并放弃本地草稿")).toBeInViewport({ ratio: 1 });
    await expect(walk(page)).toHaveValue("3");
  } finally { await srv.close(); }
});

test("切换档案只问一次，取消保留周课表改动，确认切换后不串档", async ({ page }) => {
  const srv = await startLiveTestServer();
  try {
    const { id, other } = await fixture(page, srv, true, "2026-12-23", true);
    const profile = page.getByLabel("切换当前档案");
    const date = page.getByRole("button", { name: /^2026-12-24 / });
    const time = page.getByLabel("背部与手臂开始时间");
    await date.click();
    await time.fill("19:00");
    const prompts: string[] = [];
    page.on("dialog", async dialog => {
      prompts.push(dialog.message());
      if (prompts.length === 1) await dialog.dismiss();
      else await dialog.accept();
    });
    await profile.selectOption(other);
    expect(prompts).toEqual([expect.stringMatching(/先保存草稿.*放弃.*切换档案/)]);
    await expect(profile).toHaveValue(id);
    await expect(time).toHaveValue("19:00");
    await profile.selectOption(other);
    await expect(page.getByRole("heading", { name: /^小池 ·/ })).toBeVisible();
    await date.click();
    await expect(time).toHaveCount(0);
    await profile.selectOption(id);
    await expect(page.getByRole("heading", { name: /^青禾 ·/ })).toBeVisible();
    await date.click();
    await expect(time).toHaveValue("18:30");
    expect(prompts).toHaveLength(2);
  } finally { await srv.close(); }
});
