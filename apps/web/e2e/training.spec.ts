import { api } from "./api.ts";
// 阶段 9（9e）：新手培训期在网页上走一遍（设计稿"养夏 · 培训期与开下一段设计"）：
// 第 1 周是培训期 → 没做掌握评估推不了第 2 周 → 掌握评估没掌握只能重来（侧栏列每一遍）→ 第 3 遍还没掌握照 afterMax 进第 2 周、不能再练第 4 遍、写建议找谁
// → 第 3 周保留讲解、估算超过上限的那天拆成几部分 → 一次发布、整天一起作废；全程 0 外部请求。
import { expect, test, type Page } from "@playwright/test";
import { buildReviewRecord, DECLARATION, fieldVisible } from "@yangxia/course-core";
import { startLiveTestServer } from "./server.ts";
import { createByApi } from "./wizard.ts";

type Obj = Record<string, any>;
const PASS = "AdminPass123!";
const CLI = /npm run|档案\.json|course (export|assess|plan)|\{\}/;
const day = (n: number) => new Date(Date.UTC(2026, 10, 2 + n)).toISOString().slice(0, 10);

function fill(form: { sections: { fields: any[] }[] }, values: Obj): Obj {
  const out = { ...values };
  for (const f of form.sections.flatMap((x) => x.fields)) {
    if (!f.required || f.readonly || out[f.key] !== undefined || !fieldVisible(f, out)) continue;
    const inp = f.input as Obj;
    out[f.key] = f.key.startsWith("habits.") ? 5 : inp.type === "yesno" ? false : inp.type === "enum" ? inp.options[0].value : inp.min ?? 1;
  }
  return out;
}

async function at(page: Page, srv: { setNow: (d: Date) => void }, iso: string) {
  srv.setNow(new Date(iso));
  await page.evaluate(async (pw) => {
    await fetch("/api/auth/login", { method: "POST", headers: { "Content-Type": "application/json", "X-YangXia-CSRF": "1" }, credentials: "include", body: JSON.stringify({ username: "admin", password: pw, kind: "web" }) });
  }, PASS);
}

async function review(page: Page, pid: string, week: number, next: "advance" | "repeat") {
  const rf = (await api(page, `/api/profiles/${pid}/reviews/form`, { symptoms: false })).form;
  const reviewJson = buildReviewRecord(rf, fill(rf, { symptoms: false, trainings: 3 }));
  await api(page, `/api/profiles/${pid}/reviews`, { startDate: rf.start, week, reviewJson, reviewMd: `${DECLARATION}\n\n第 ${week} 周`, next });
}

async function init(page: Page, srv: Awaited<ReturnType<typeof startLiveTestServer>>) {
  await page.goto(srv.baseUrl);
  await page.locator('input[name="setupCode"]').fill(srv.setupCode);
  await page.locator('input[name="password"]').fill(PASS);
  await page.locator('input[name="confirmPassword"]').fill(PASS);
  await page.getByRole("button", { name: "创建管理员并进入" }).click();
  await expect(page.getByRole("heading", { name: "尚未建立或选择档案" })).toBeVisible();
}

test("培训期：没掌握只能重来、第 3 遍照 afterMax、拆成几部分一次发布整天作废；0 外部请求", async ({ page }) => {
  const srv = await startLiveTestServer();
  const external: string[] = [];
  page.on("request", (r) => {
    if (!r.url().startsWith(srv.baseUrl) && !r.url().startsWith("data:")) external.push(r.url());
  });
  try {
    await page.setViewportSize({ width: 1440, height: 900 });
    await init(page, srv);
    const f = await api(page, "/api/intake/form", { stage: "18–39 岁", venue: "home", product: "18-39岁-居家版" });
    expect(f.form.training).toBeTruthy();

    // 新手（入门评估 base 0）：第一段第 1 周是培训期
    const screening = Object.fromEntries((f.form.screening.items as string[]).map((x) => [x, "否"]));
    const created = await createByApi(page, api, "/api/profiles/from-intake", {
      input: { answers: { stage: "18–39 岁", venue: "home", product: "18-39岁-居家版", conditions: { 高血压: false }, screening }, startDate: day(0), timezone: "Asia/Shanghai", wake: "07:00", code: "培训甲", birth: "1995-05", body: "不记", choices: ["table-row"] },
      initialAssessment: { schema: "yangxia.assessment" + "/1", date: day(0), kind: "入门", base: 0, tests: [{ id: "pushup-test", level: 2, value: 8 }] },
    });
    const pid = created.id as string;

    // 第 1 遍周末：复盘页标"培训期 · 第 1 遍"，推不了第 2 周，直接转到掌握评估
    await at(page, srv, `${day(6)}T10:00:00.000Z`);
    await page.reload();
    await page.getByRole("button", { name: "评估与复盘" }).click();
    await expect(page.getByText("培训期 · 第 1 遍")).toBeVisible();
    const side = page.locator("aside.side");
    await expect(side.getByText("这一周是培训期（第 1 遍）")).toBeVisible();
    await expect(side.getByText("还剩 2 遍")).toBeVisible();
    await expect(page.getByRole("button", { name: /推到第 2 周/ })).toBeDisabled();
    await page.getByRole("button", { name: "去做掌握评估" }).click();
    await expect(page.getByRole("heading", { name: "培训评估" })).toBeVisible();
    await page.getByLabel("哪天做的").fill(day(6));
    for (const q of [/这一周排的跟练课程都练过/, /每一组都跟上了呼吸/, /每个动作都知道哪里发力/]) await page.getByRole("group", { name: q }).getByRole("button", { name: "是", exact: true }).click();
    await page.getByRole("group", { name: /对照要领卡/ }).getByRole("button", { name: "否", exact: true }).click();
    await expect(page.locator(".ms-verdict")).toContainText("没掌握");
    await expect(page.locator(".ms-verdict")).toContainText("第 1 周再练一遍（第 2 遍）");
    await page.getByRole("button", { name: "保存掌握评估" }).click();
    await expect(page.locator(".ms-verdict")).toContainText("服务端重算的结论");
    await page.getByRole("button", { name: "回到复盘定下一周" }).click();
    await expect(side.locator(".tr-passes li").first()).toContainText("没掌握");
    await expect(page.getByRole("button", { name: "重新做掌握评估" })).toBeVisible();
    await expect(page.getByRole("button", { name: /推到第 2 周/ })).toBeDisabled();
    expect(await page.locator("main").innerText()).not.toMatch(CLI);

    // 第 1 周再练两遍（都没做评估）：第 3 遍以后不能再练第 4 遍，照 afterMax 进第 2 周，写建议找谁
    await at(page, srv, `${day(7)}T02:00:00.000Z`);
    await review(page, pid, 1, "repeat");
    await at(page, srv, `${day(14)}T02:00:00.000Z`);
    await review(page, pid, 1, "repeat");
    await at(page, srv, `${day(21)}T02:00:00.000Z`);
    await page.reload();
    await page.getByRole("button", { name: "评估与复盘" }).click();
    await expect(page.getByText("培训期 · 第 3 遍")).toBeVisible();
    await expect(page.getByRole("button", { name: /第 1 周重来一次/ })).toBeDisabled();
    await expect(page.getByText("第 1 周最多练 3 遍：照规则进第 2 周，保留培训期提示")).toBeVisible();
    await expect(page.locator(".tr-refer")).toContainText("建议找康复治疗师或有资质的教练");
    await expect(page.getByRole("button", { name: /推到第 2 周/ })).toBeEnabled();
    await review(page, pid, 1, "advance");
    await at(page, srv, `${day(28)}T02:00:00.000Z`);
    await review(page, pid, 2, "advance");

    // 第 3 周：保留讲解，估算超过上限的那天拆成几部分；一次发布、整天一起作废
    await page.reload();
    await page.getByRole("button", { name: "排课中心" }).click();
    await expect(page.getByText("这一周的课带呼吸练习和动作前讲解")).toBeVisible();
    const days = page.getByRole("group", { name: "训练日" });
    const splitDay = days.getByRole("button").filter({ hasText: /拆成 \d 部分/ }).first();
    await expect(splitDay).toBeVisible();
    await splitDay.click();
    const box = page.locator(".split-box");
    await expect(box.getByText(/拆成 \d 部分，要当天练完/)).toBeVisible();
    const n = await box.locator(".split-part").count();
    expect(n).toBeGreaterThan(1);
    const title = await splitDay.locator(".d").innerText();
    expect(title).toMatch(/^(腿臀训练|胸肩与核心|背部与手臂|全身循环)$/);
    await page.getByRole("button", { name: `发布第 3 周 ${title}课程（${n} 部分）`, exact: true }).click();
    const published = page.getByRole("status").filter({ hasText: `已发布第 3 周「${title}」，拆成 ${n} 部分` });
    await expect(published).toBeVisible();
    await expect(published).toContainText("请在手机上刷新并核对当天状态");
    await expect(published).toContainText("网页无法确认手机已收到");
    await expect(published).toContainText(`共 ${n} 部分，请取齐后在同一天按顺序练完`);
    const group = page.locator(".part-group");
    await expect(group.getByText(`拆成 ${n} 部分 · 要当天练完`)).toBeVisible();
    await expect(group.locator(".part-row .part-n")).toHaveCount(n);
    await expect(group).toContainText("保留讲解");
    await expect(group).toContainText(`${title} · 第 ${n} 部分，共 ${n} 部分`);
    await expect(group).not.toContainText(/[A-D] 日/);
    page.once("dialog", (d) => void d.accept("换一天练"));
    await group.getByRole("button", { name: `作废这一天（${n} 部分一起）` }).click();
    await expect(page.getByText(`已作废这一天的 ${n} 部分`)).toBeVisible();
    const sched = await api(page, `/api/profiles/${pid}/schedule`);
    expect(sched.activeCourses).toHaveLength(0);
    expect(sched.invalidatedCourses.filter((c: Obj) => c.week === 3)).toHaveLength(n);
    await expect(page.getByText(new RegExp(`第 1 段第 3 周 · ${title} · 第 ${n} 部分，共 ${n} 部分`))).toBeVisible();
    expect(await page.locator("main").innerText()).not.toMatch(CLI);
    expect(external).toEqual([]);
  } finally {
    await srv.close();
  }
});

test("健身房排课预览和发布后都能区分同一天的两种替代", async ({ page }) => {
  const srv = await startLiveTestServer();
  try {
    await init(page, srv);
    const answers = { stage: "18–39 岁", venue: "gym", product: "18-39岁-健身房版" };
    const { form } = await api(page, "/api/intake/form", answers);
    const screening = Object.fromEntries(form.screening.items.map((x: string) => [x, "否"]));
    await createByApi(page, api, "/api/profiles/from-intake", {
      input: { answers: { ...answers, conditions: { 高血压: false }, screening }, startDate: day(0),
        timezone: "Asia/Shanghai", wake: "07:00", code: "健身甲", birth: "1995-05", body: "不记", choices: [] },
      initialAssessment: { date: day(0), kind: "入门", base: 2, tests: [] }, trainingChoice: false,
    });
    await page.reload();
    await page.getByRole("button", { name: "排课中心" }).click();
    for (const [d, label] of [["B", "上斜哑铃卧推换哑铃平板卧推"], ["C", "坐姿划船换龙门架低位划船"]]) {
      await page.locator(".day-card").filter({ hasText: d + " 日" }).click();
      await expect(page.getByText(/一并发布.*现场核对/)).toContainText(label);
      await page.getByRole("button", { name: "发布第 1 周 " + d + " 日课程" }).click();
      const card = page.locator(".card-soft").filter({ has: page.getByText("第 1 周 · " + d + " 日 · " + label, { exact: true }) });
      await expect(card).toContainText("每次练之前确认");
      await expect(card).toContainText("承重");
    }
    await expect(page.getByText("第 1 周 · C 日 · 坐姿划船换支撑划船", { exact: true })).toBeVisible();
  } finally {
    await srv.close();
  }
});
