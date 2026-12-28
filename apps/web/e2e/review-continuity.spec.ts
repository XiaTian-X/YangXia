import { expect, test, type Locator, type Page } from "@playwright/test";
import { ASSESS_FORMAT, DAY_FORMAT, DECLARATION, buildReviewRecord } from "@yangxia/course-core";
import { api } from "./api.ts";
import { startLiveTestServer } from "./server.ts";
import { createByApi } from "./wizard.ts";

const password = "AdminPass123!";
const start = "2026-11-02";
const end = "2026-11-08";
const note = "下周把垫子提前铺好";
const button = (page: Page, name: string) => page.getByRole("button", { name, exact: true });
const back = (page: Page) => page.getByRole("tab", { name: "周复盘与个人进度" });
const advance = (page: Page) => page.getByRole("button", { name: /推到第 2 周/ });
const repeat = (page: Page) => page.getByRole("button", { name: /第 1 周重来一次/ });
const walk = (page: Page) => page.getByRole("spinbutton", {name:/散步：这一周达标几天/});
const mind = (page: Page) => page.getByRole("spinbutton", {name:/冥想：这一周达标几天/});
const later = (page: Page) => page.getByRole("button", { name: /暂不安排下一周/ });
const noSymptoms = (page: Page) => page.getByRole("group", { name: "有没有疼痛、头晕、胸闷" }).getByRole("button", { name: "没有" });

type Server = Awaited<ReturnType<typeof startLiveTestServer>>;
async function onScreen(target: Locator) {
  await expect(target).toBeInViewport({ ratio: 1 });
  await expect.poll(() => target.evaluate(el => {
    const r = el.getBoundingClientRect();
    return r.top >= document.querySelector(".appbar")!.getBoundingClientRect().bottom &&
      r.bottom <= document.querySelector(".bottomnav")!.getBoundingClientRect().top &&
      el.contains(document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2));
  })).toBe(true);
}
async function open(page: Page, srv: Server, opts: { ordinary?: boolean; nextDay?: boolean; second?: boolean } = {}) {
  await page.goto(srv.baseUrl);
  await page.locator('input[name="setupCode"]').fill(srv.setupCode);
  await page.locator('input[name="password"]').fill(password);
  await page.locator('input[name="confirmPassword"]').fill(password);
  await button(page, "创建管理员并进入").click();
  await expect(page.getByRole("heading", { name: "尚未建立或选择档案" })).toBeVisible();
  const answers = { stage: "18–39 岁", venue: "home", product: "18-39岁-居家版" };
  const { form } = await api(page, "/api/intake/form", answers);
  const screening = Object.fromEntries(form.screening.items.map((k: string) => [k, "否"]));
  const create = (code: string, isManaged: boolean) => createByApi(page, api, "/api/profiles/from-intake", {
    isManaged,
    input: { answers: { ...answers, conditions: { 高血压: false }, screening }, startDate: start, timezone: "Asia/Shanghai",
      wake: "07:00", code, birth: "1995-05", body: "不记", choices: ["table-row"] },
    initialAssessment: { schema: ASSESS_FORMAT, date: start, kind: "入门", base: opts.ordinary ? 2 : 0,
      tests: [{ id: "pushup-test", level: 2, value: 8 }] },
  });
  const { id } = await create("培训甲", false);
  const other = opts.second ? (await create("培训乙", true)).id : undefined;
  srv.setNow(new Date((opts.nextDay ? "2026-11-09" : end) + "T10:00:00Z"));
  await api(page, "/api/auth/login", { username: "admin", password, kind: "web" });
  await page.reload();
  if (other) await page.getByLabel("切换当前档案").selectOption(id);
  await page.getByRole("button", {name:/^评估与?复盘$/}).click();
  await expect(page.getByLabel("核对哪一周")).toHaveValue(start);
  const path = "/api/profiles/" + id;
  const writes: string[] = [];
  page.on("request", req => {
    if (req.method() === "POST" && ["/reviews", "/assessments", "/calendar"].some(k => req.url().endsWith(path + k))) {
      writes.push(new URL(req.url()).pathname.slice(path.length));
    }
  });
  return { id, other, path, writes };
}

async function fill(page: Page, trainings = 3) {
  await Promise.all([page.waitForResponse(r => r.url().endsWith("/reviews/form")), noSymptoms(page).click()]);
  await page.locator("#rv-tr").fill(String(trainings));
  await walk(page).fill("6");
  await mind(page).fill("5");
  await page.locator("#rv-md").fill(note);
}

async function checkDraft(page: Page, trainings = 3) {
  await expect(page.getByLabel("核对哪一周")).toHaveValue(start);
  await expect(page.locator("#rv-tr")).toHaveValue(String(trainings));
  await expect(walk(page)).toHaveValue("6");
  await expect(mind(page)).toHaveValue("5");
  await expect(page.locator("#rv-md")).toHaveValue(note);
  await expect(noSymptoms(page)).toHaveAttribute("aria-pressed", "true");
}

async function assess(page: Page, passed = true) {
  await page.getByRole("button", { name: /^(去做|重新做)掌握评估$/ }).click();
  await answerMastery(page, passed);
}

async function answerMastery(page: Page, passed = true) {
  await expect(page.locator(".ms-week")).toContainText("第 1 段第 1 周 · 第 1 遍");
  await page.getByLabel("哪天做的").fill(end);
  for (const [name, answer] of [[/这一周排的跟练课程都练过/, "是"], [/每一组都跟上了呼吸/, "是"],
    [/对照要领卡/, passed ? "是" : "否"], [/每个动作都知道哪里发力/, "是"]] as const) {
    await page.getByRole("group", { name }).getByRole("button", { name: answer, exact: true }).click();
  }
}

async function saveAssessment(page: Page) {
  await button(page, "保存掌握评估").click();
  await button(page, "回到复盘定下一周").click();
}

async function saveOnly(page: Page) {
  await later(page).click();
  await button(page, "只保存本周复盘").click();
  await expect(page.locator(".review-receipt")).toContainText("暂未推进训练周");
  await button(page, "查看原周记录").click();
  await expect(page.getByText(/已回填第 1 版/)).toBeVisible();
}

// 三次是原缺陷的未提交输入，不用它判断是否已覆盖全周。掌握结论来自逐项回答。
for (const mode of ["未保存", "没掌握", "掌握"]) {
  test(`培训周填好复盘再做评估（${mode}），回到原遍仍有填写，复盘没有被代存`, async ({ page }) => {
    const srv = await startLiveTestServer();
    try {
      const { writes } = await open(page, srv);
      await fill(page);
      await repeat(page).click();
      await assess(page, mode !== "没掌握");
      if (mode === "未保存") await back(page).click();
      else await saveAssessment(page);
      await checkDraft(page);
      await expect(page.getByText("培训期 · 第 1 遍")).toBeVisible();
      if (mode === "掌握") await expect(advance(page)).toBeEnabled();
      else await expect(advance(page)).toBeDisabled();
      if (mode !== "未保存") await expect(page.locator(".next-opt[aria-pressed=true]")).toHaveCount(0);
      expect(writes).toEqual(mode === "未保存" ? [] : ["/assessments"]);
      if (mode === "没掌握") {
        await assess(page);
        await saveAssessment(page);
        await checkDraft(page);
        await expect(advance(page)).toBeEnabled();
        expect(writes).toEqual(["/assessments", "/assessments"]);
      }
    } finally { await srv.close(); }
  });
}

test("普通周切到评估再回来保留展开位置及有效填写，不新增培训任务", async ({ page }) => {
  const srv = await startLiveTestServer();
  try {
    const { writes } = await open(page, srv, { ordinary: true, nextDay: true });
    await page.locator("summary").filter({ hasText: "看记录或补充实际次数" }).click();
    await page.locator("summary").filter({ hasText: "动作表现和复盘正文" }).click();
    await fill(page);
    await later(page).click();
    await page.getByRole("tab", { name: "评估", exact: true }).click();
    await expect(page.getByRole("heading", { name: "入门评估", exact: true })).toBeVisible();
    await back(page).click();
    await checkDraft(page);
    await expect(page.locator("#rv-tr")).toBeVisible();
    await expect(page.locator("#rv-md")).toBeVisible();
    await expect(button(page, "去做掌握评估")).toHaveCount(0);
    expect(writes).toEqual([]);
  } finally { await srv.close(); }
});

test("未评估也能只保存本周，补做掌握评估后原版还在且未自动推进", async ({ page }) => {
  const srv = await startLiveTestServer();
  try {
    const { writes } = await open(page, srv, { nextDay: true });
    await fill(page);
    await saveOnly(page);
    await expect(button(page,"先填本周复盘")).toHaveCount(0);
    await button(page,"去选下一步").click();
    await expect(repeat(page)).toBeFocused();
    await assess(page);
    await saveAssessment(page);
    await expect(page.getByLabel("核对哪一周")).toHaveValue(start);
    await expect(page.getByText(/已回填第 1 版/)).toBeVisible();
    await expect(page.locator("#rv-tr")).toHaveValue("3");
    await expect(walk(page)).toHaveValue("6");
    await expect(mind(page)).toHaveValue("5");
    await expect(page.locator("#rv-md")).toHaveValue(DECLARATION + "\n\n" + note);
    await expect(advance(page)).toBeEnabled();
    await expect(later(page).and(page.locator(":enabled"))).toHaveCount(0);
    await advance(page).click();
    await expect(button(page, "确认进入第 2 周")).toBeEnabled();
    await repeat(page).click();
    await expect(button(page, "确认重练第 1 周")).toBeEnabled();
    expect(writes).toEqual(["/reviews", "/assessments"]);
  } finally { await srv.close(); }
});

test("复盘已保存后又修改，补评估时保留本页改动，服务端原版不变", async ({ page }) => {
  const srv = await startLiveTestServer();
  try {
    const { writes, path } = await open(page, srv, { nextDay: true });
    await fill(page, 4);
    await saveOnly(page);
    await walk(page).fill("5");
    await assess(page);
    await expect(page.getByText(/原复盘已保存，另有修改未保存/)).toBeVisible();
    await saveAssessment(page);
    await expect(walk(page)).toHaveValue("5");
    const { saved, history } = await api(page, path + "/reviews/form", { startDate: start });
    expect(saved.record.habits.散步).toBe(6);
    expect(history).toEqual([]);
    expect(writes).toEqual(["/reviews", "/assessments"]);
  } finally { await srv.close(); }
});

test("原周未提交的评估跨夜返回，仍定位同一遍，前一天的下一周选择须重选", async ({ page }) => {
  const srv = await startLiveTestServer();
  try {
    const { writes } = await open(page, srv);
    await fill(page, 4);
    await repeat(page).click();
    await assess(page);
    srv.setNow(new Date("2026-11-08T16:01:00Z")); // 上海 11 月 9 日
    await back(page).click();
    await checkDraft(page, 4);
    await expect(page.getByText("培训期 · 第 1 遍")).toBeVisible();
    await expect(page.locator(".next-opt[aria-pressed=true]")).toHaveCount(0);
    await expect(advance(page)).toBeDisabled();
    expect(writes).toEqual([]);
  } finally { await srv.close(); }
});

test("不做掌握评估也能直接重练，下一遍另起一周且没有自动发布", async ({ page }) => {
  const srv = await startLiveTestServer();
  try {
    const { writes, path } = await open(page, srv, { nextDay: true });
    await fill(page, 4);
    await expect(advance(page)).toBeDisabled();
    await repeat(page).click();
    await button(page, "保存并重练第 1 周").click();
    const receipt = page.locator(".review-receipt");
    await expect(receipt).toContainText("重练第 1 周");
    await expect(receipt).toContainText("2026-11-09");
    await expect(receipt).toContainText("第 2 遍");
    const { form } = await api(page, path + "/reviews/form", {});
    expect(form).toMatchObject({ start: "2026-11-09", week: 1, training: { attempt: 2 } });
    await button(page, "查看原周记录").click();
    const week = page.getByLabel("核对哪一周");
    await expect(week).toHaveValue(start);
    await walk(page).fill("4");
    page.once("dialog", dialog => dialog.dismiss());
    await week.selectOption("2026-11-09");
    await expect(week).toHaveValue(start);
    await expect(walk(page)).toHaveValue("4");
    page.once("dialog", dialog => dialog.accept());
    await week.selectOption("2026-11-09");
    await expect(page.getByText("培训期 · 第 2 遍")).toBeVisible();
    await expect(week).toHaveValue("2026-11-09");
    await expect(walk(page)).toHaveValue("");
    await expect(button(page, "去做掌握评估")).toHaveCount(0);
    await expect(page.getByText(/2026-11-15 起再核对能否评估/)).toBeVisible();
    expect(writes).toEqual(["/reviews"]);
  } finally { await srv.close(); }
});

test("掌握评估已写入但响应丢失，重读后仅一次提交，四次训练和原周填写都在", async ({ page }) => {
  const srv = await startLiveTestServer();
  try {
    const { path, writes } = await open(page, srv, { nextDay: true });
    await page.setViewportSize({ width: 320, height: 720 });
    await fill(page, 4);
    await assess(page);
    const shown = async (name: string) => {
      const target = button(page, name);
      await expect(target).toBeEnabled();
      await expect(target).toBeInViewport({ ratio: 1 });
      expect(await target.evaluate(el => {
        const rect = el.getBoundingClientRect();
        return rect.top >= document.querySelector(".appbar")!.getBoundingClientRect().bottom &&
          rect.bottom <= document.querySelector(".bottomnav")!.getBoundingClientRect().top;
      })).toBeTruthy();
    };
    let wrongWeek = true;
    await page.route("**" + path + "/assessments", async route => {
      if (route.request().method() !== "POST") {
        if (!wrongWeek) return route.continue();
        // 新增一条且版本恰好加一，但记录属于另一周，不能认作本次保存。
        const response = await route.fetch();
        const json = await response.json();
        json.assessments.find((a: { kind: string }) => a.kind === "培训").record.start = "2026-10-26";
        return route.fulfill({ response, json });
      }
      const result = await route.fetch();
      expect(result.status()).toBe(201);
      await route.abort();
    });
    await button(page, "保存掌握评估").click();
    await shown("重新核对评估");
    await expect(button(page, "保存掌握评估").and(page.locator(":enabled"))).toHaveCount(0);
    await button(page, "重新核对评估").click();
    await expect(page.getByRole("alert").filter({ hasText: "未能唯一核实" })).toBeVisible();
    await expect(button(page, "回到复盘定下一周")).toHaveCount(0);
    await shown("重新核对评估");
    await button(page, "先回原周核对").click();
    await expect(page.locator("#rv-md")).toHaveValue(note);
    await button(page, "继续核对评估").click();
    wrongWeek = false;
    await button(page, "重新核对评估").click();
    await shown("回到复盘定下一周");
    await expect(page.getByLabel("哪天做的")).toHaveValue(end);
    await expect(page.locator('.ms-yn .yes[aria-pressed="true"]')).toHaveCount(4);
    await button(page, "回到复盘定下一周").click();
    await checkDraft(page, 4);
    await onScreen(page.getByRole("status").filter({hasText:"掌握评估已保存。"}));
    await expect(advance(page)).toBeEnabled();
    expect(writes).toEqual(["/assessments"]);
  } finally { await srv.close(); }
});

test("掌握评估已存但丢回执，另一设备又保存原周，核对唯一评估后可逐项取舍并继续", async ({ page }) => {
  const srv = await startLiveTestServer();
  try {
    const { path, writes } = await open(page, srv, { nextDay: true });
    await page.setViewportSize({ width: 360, height: 800 });
    await fill(page, 4);
    await assess(page);
    await page.route("**" + path + "/assessments", async route => {
      if (route.request().method() !== "POST") return route.continue();
      expect((await route.fetch()).status()).toBe(201);
      await route.abort();
    });
    await button(page, "保存掌握评估").click();
    await expect(button(page, "重新核对评估")).toBeVisible();

    // 本机评估已经写入。核对前再从别处保存一份复盘，档案版本比提交前多了两版。
    const readWeek = () => api(page, path + "/reviews/form", { startDate: start, symptoms: false });
    const { form, version } = await readWeek();
    const otherNote = DECLARATION + "\n\n另一台设备记下的安排";
    await api(page, path + "/reviews", {
      expectedVersion: version, startDate: start, week: 1, reviewMd: otherNote,
      reviewJson: buildReviewRecord(form, { "habits.散步": 2, "habits.冥想": 5, trainings: 4, symptoms: false }),
    });
    await button(page, "重新核对评估").click();
    await expect(page.locator('.ms-yn .yes[aria-pressed="true"]')).toHaveCount(4);
    await button(page, "回到复盘定下一周").click();
    await expect(page.getByLabel("核对哪一周")).toHaveValue(start);
    const changes = page.getByRole("alert").filter({ hasText: "本页填写" });
    await expect(changes).toContainText(note);
    await expect(changes).toContainText("另一台设备记下的安排");
    await expect(walk(page)).toHaveValue("2");
    await expect(noSymptoms(page)).toHaveAttribute("aria-pressed", "false");
    await expect(page.locator(".next-opt[aria-pressed=true]")).toHaveCount(0);
    const submit = page.locator("section").filter({ has: page.getByRole("heading", { name: /下一周怎么走/ }) })
      .locator("button.btn.primary.big");
    await changes.getByRole("button", { name: "复盘正文，用最新记录" }).click();
    await expect(submit).toBeDisabled();
    await changes.getByRole("button", { name: /使用本页填写/ }).click();
    await expect(changes).toHaveCount(0);
    await expect(walk(page)).toHaveValue("6");
    await expect(page.locator("#rv-md")).toHaveValue(otherNote);
    await Promise.all([page.waitForResponse(r => r.url().endsWith("/reviews/form")), noSymptoms(page).click()]);
    await advance(page).click();
    expect(writes).toEqual(["/assessments", "/reviews"]);

    // 仅显式确认才写入更正。预览时另一设备的版本和原周必须仍在。
    await submit.click();
    await expect(button(page, "确认更正并保存")).toBeEnabled();
    expect(await readWeek()).toMatchObject({
      version: version + 1, historical: false, history: [],
      saved: { md: otherNote, record: { habits: { 散步: 2 } } },
    });
    await button(page, "确认更正并保存").click();
    await expect(page.locator(".review-receipt")).toContainText("进入第 2 周");
    expect(await readWeek()).toMatchObject({
      version: version + 2, historical: true,
      saved: { md: otherNote, record: { habits: { 散步: 6 } } },
      history: [{ md: otherNote, record: { habits: { 散步: 2 } } }],
    });
    expect(writes).toEqual(["/assessments", "/reviews", "/reviews", "/reviews"]);
  } finally { await srv.close(); }
});

test("做完评估后手机补传原周不适，回到复盘不再采纳原来选的没有", async ({ page }) => {
  const srv = await startLiveTestServer();
  try {
    const { id, writes } = await open(page, srv, { nextDay: true });
    await fill(page, 4);
    await repeat(page).click();
    await assess(page);
    await button(page, "保存掌握评估").click();
    await expect(button(page, "回到复盘定下一周")).toBeVisible();
    await api(page, "/api/mobile/day-events", {
      profileId: id, offline: true,
      event: { schema: DAY_FORMAT, id: "late-after-mastery", date: end, decision: "今天不练",
        symptoms: { pain: true, dizzy: false, chest: false } },
    });
    await button(page, "回到复盘定下一周").click();
    await expect(page.locator('[data-review-field="symptoms"]')).toContainText("不能取消");
    await expect(noSymptoms(page)).toHaveCount(0);
    await expect(advance(page)).toBeDisabled();
    await expect(page.locator(".next-opt[aria-pressed=true]")).toHaveCount(0);
    await expect(page.locator("#rv-md")).toHaveValue(note);
    await expect(walk(page)).toHaveValue("6");
    expect(writes).toEqual(["/assessments"]);
  } finally { await srv.close(); }
});

test("在评估页切换档案，取消时保留复盘，确认离开后不带出原人的填写", async ({ page }) => {
  const srv = await startLiveTestServer();
  try {
    const { id, other, writes } = await open(page, srv, { second: true });
    await fill(page);
    await assess(page);
    const profile = page.getByLabel("切换当前档案");
    const prompts: string[] = [];
    page.on("dialog", async dialog => {
      prompts.push(dialog.message());
      if (prompts.length === 1) await dialog.dismiss();
      else await dialog.accept();
    });
    await profile.selectOption(other);
    await expect(profile).toHaveValue(id);
    await back(page).click();
    await checkDraft(page);
    await profile.selectOption(other);
    await expect(page.locator(".review-page .crumb")).toContainText("培训乙");
    await expect(page.locator("#rv-md")).toHaveValue("");
    await expect(walk(page)).toHaveValue("");
    await profile.selectOption(id);
    await expect(page.locator(".review-page .crumb")).toContainText("培训甲");
    await expect(page.locator("#rv-md")).toHaveValue("");
    expect(prompts).toHaveLength(2);
    expect(writes).toEqual([]);
    expect(await page.evaluate(() => JSON.stringify([location.href, localStorage, sessionStorage]))).not.toContain(note);
  } finally { await srv.close(); }
});

test("评估期间另存了原周复盘，有冲突的两项分开核对，旧填写不能覆盖新版本", async ({ page }) => {
  const srv = await startLiveTestServer();
  try {
    const { path, writes } = await open(page, srv, { nextDay: true });
    await fill(page, 4);
    await assess(page);
    const { form, version } = await api(page, path + "/reviews/form", { startDate: start, symptoms: false });
    const reviewMd = DECLARATION + "\n\n已换过防滑垫";
    await api(page, path + "/reviews", {
      expectedVersion: version, startDate: start, week: 1, reviewMd,
      reviewJson: buildReviewRecord(form, { "habits.散步": 2, "habits.冥想": 5, trainings: 4, symptoms: false }),
    });
    await back(page).click();
    const changes = page.getByRole("alert").filter({ hasText: "本页填写" });
    await expect(changes).toContainText(note);
    await expect(changes).toContainText("已换过防滑垫");
    await expect(walk(page)).toHaveValue("2");
    await expect(page.locator("#rv-md")).toHaveValue(reviewMd);
    await expect(changes.getByRole("button", {name:/用最新记录/})).toHaveCount(2);
    await expect(changes.getByRole("button", {name:"使用本页填写"})).toHaveCount(2);
    await expect(back(page)).toBeDisabled();
    await changes.getByRole("button", { name: /散步.*用最新记录/ }).click();
    await expect(button(page, "保存复盘")).toBeDisabled();
    await changes.getByRole("button", { name: /使用本页填写/ }).click();
    await expect(changes).toHaveCount(0);
    await expect(page.locator("#rv-md")).toHaveValue(note);
    await page.getByText("预览保存内容", { exact:true }).click();
    await expect(page.locator("details pre").filter({hasText:note})).toHaveText(DECLARATION+"\n\n"+note);
    await expect(noSymptoms(page)).toHaveAttribute("aria-pressed", "false");
    expect(writes).toEqual(["/reviews"]);
  } finally { await srv.close(); }
});

test("掌握评估未发出且重读无结果，只读返回保留填写，继续核对时不能重复提交", async ({ page }) => {
  const srv = await startLiveTestServer();
  try {
    const { path, writes } = await open(page, srv, { nextDay: true });
    await fill(page, 4);
    await later(page).click();
    await expect(button(page, "只保存本周复盘")).toBeEnabled();
    await assess(page);
    await page.route("**" + path + "/assessments", route =>
      route.request().method() === "POST" ? route.abort() : route.continue());
    await button(page, "保存掌握评估").click();
    await button(page, "重新核对评估").click();
    await expect(page.getByRole("alert").filter({ hasText: "未能唯一核实" })).toBeVisible();
    await button(page, "先回原周核对").click();
    await checkDraft(page, 4);
    await expect(page.locator(".review-fields")).toHaveAttribute("disabled", "");
    await expect(page.locator("#rv-md")).toBeDisabled();
    await expect(button(page, "只保存本周复盘")).toBeDisabled();
    await button(page, "继续核对评估").click();
    await expect(button(page, "重新核对评估")).toBeEnabled();
    await expect(button(page, "保存掌握评估").and(page.locator(":enabled"))).toHaveCount(0);
    await expect(button(page, "回到复盘定下一周")).toHaveCount(0);
    await button(page, "重新核对评估").click();
    await button(page, "保留复盘，按最新记录继续").click();
    await checkDraft(page, 4);
    await expect(page.getByText(/已按最新记录返回/)).toBeVisible();
    await expect(advance(page)).toBeDisabled();
    await expect(repeat(page)).toBeEnabled();
    expect(writes).toEqual(["/assessments"]);
  } finally { await srv.close(); }
});

test("培训周第六天显示档案当地的评估开放日，没有提前办理入口", async ({ page }) => {
  const srv = await startLiveTestServer();
  try {
    // 只改建档后的测试时钟，上海当地 11 月 7 日 23:59。
    const { writes } = await open(page, { ...srv, setNow: () => srv.setNow(new Date("2026-11-07T15:59:00Z")) });
    await expect(page.getByText(/2026-11-08 起再核对能否评估/)).toBeVisible();
    await expect(button(page, "去做掌握评估")).toHaveCount(0);
    expect(writes).toEqual([]);
  } finally { await srv.close(); }
});

for (const lost of [false, true]) {
  test(`第 3 遍末补传不适，${lost ? "丢回执后重读" : "正常保存"}显示第 4 遍日期和限制，不引导发课`, async ({ page }) => {
    const srv = await startLiveTestServer();
    try {
      const { path, id, writes } = await open(page, srv, { nextDay: true });
      for (const date of ["2026-11-09", "2026-11-16", "2026-11-23"]) {
        srv.setNow(new Date(date + "T10:00:00Z"));
        await api(page, "/api/auth/login", { username: "admin", password, kind: "web" });
        if (date === "2026-11-23") break;
        const { form, version } = await api(page, path + "/reviews/form", { symptoms: false });
        await api(page, path + "/reviews", {
          expectedVersion: version, startDate: form.start, week: 1, next: "repeat",
          reviewJson: buildReviewRecord(form, { "habits.散步": 5, "habits.冥想": 5, trainings: 3, symptoms: false }),
          reviewMd: DECLARATION + "\n\n按原周重练",
        });
      }
      await api(page, "/api/mobile/day-events", {
        profileId: id, offline: true,
        event: { schema: DAY_FORMAT, id: "late-third", date: "2026-11-22", decision: "今天不练",
          symptoms: { pain: true, dizzy: false, chest: false } },
      });
      await page.reload();
      await button(page, "评估与复盘").click();
      await expect(page.getByText("培训期 · 第 3 遍")).toBeVisible();
      await page.setViewportSize({ width: 360, height: 800 });
      await expect(advance(page)).toBeDisabled();
      await expect(repeat(page)).toBeEnabled();
      await page.locator("#rv-tr").fill("3");
      await walk(page).fill("5");
      await mind(page).fill("5");
      await page.locator("#rv-md").fill(note);
      await repeat(page).click();
      await expect(page.locator("aside.side")).toContainText("排课中心核对限制");
      await expect(page.locator("aside.side")).not.toContainText("重新发布课程");
      if (lost) await page.route("**" + path + "/reviews", async route => {
        expect((await route.fetch()).status()).toBe(201);
        await route.abort();
      });
      await button(page, "保存并重练第 1 周").click();
      if (lost) await button(page, "重新核对原周").click();
      const notice = page.locator(".review-page .banner.ok").filter({ hasText: "不适记录仍有效" });
      await expect(notice).toContainText("第 4 遍");
      await expect(notice).toContainText("2026-11-23 至 2026-11-29");
      await expect(notice).toContainText("排课中心核对限制");
      await expect(notice).not.toContainText(/发布课程|发课/);
      await expect(notice).toBeFocused();
      await onScreen(notice);
      await onScreen(button(page, "查看剩余限制"));
      await expect(button(page, "安排下一练")).toHaveCount(0);
      expect(writes).toEqual(["/reviews", "/reviews", "/reviews"]);
    } finally { await srv.close(); }
  });
}

test("历史第一遍不会把当前第二遍的掌握评估当成自己的", async ({page}) => {
  const srv = await startLiveTestServer();
  try {
    const {path, writes} = await open(page, srv, {nextDay:true});
    const {form, version} = await api(page, path + "/reviews/form", {symptoms:false});
    await api(page, path + "/reviews", {
      expectedVersion:version, startDate:start, week:1, next:"repeat",
      reviewJson: buildReviewRecord(form, {"habits.散步":5, "habits.冥想":5, trainings:3, symptoms:false}),
      reviewMd:DECLARATION + "\n\n第一遍",
    });
    srv.setNow(new Date("2026-11-16T02:00:00Z"));
    await api(page, "/api/auth/login", {username:"admin", password, kind:"web"});
    await page.reload();
    await button(page, "评估与复盘").click();
    await expect(page.getByText("培训期 · 第 2 遍")).toBeVisible();
    await page.getByLabel("核对哪一周").selectOption(start);
    await expect(page.getByText(/已回填第 1 版/)).toBeVisible();
    await walk(page).fill("4");
    await page.getByRole("tab", {name:"评估",exact:true}).click();
    await page.getByRole("tab", {name:"培训",exact:true}).click();
    await expect(page.getByText(/这份复盘和当前培训周不一致/)).toBeVisible();
    await expect(button(page, "保存掌握评估")).toHaveCount(0);
    await back(page).click();
    await expect(page.getByLabel("核对哪一周")).toHaveValue(start);
    await expect(walk(page)).toHaveValue("4");
    expect(writes).toEqual(["/reviews"]);
  } finally { await srv.close(); }
});

test("评估回执未核实时异端更正，两轮只读往返及读取失败重试都核对原周", async ({page}) => {
  const srv = await startLiveTestServer();
  try {
    const {path, writes} = await open(page, srv, {nextDay:true});
    await fill(page, 4);
    await assess(page);
    await page.route("**" + path + "/assessments", route =>
      route.request().method() === "POST" ? route.abort() : route.continue());
    await button(page, "保存掌握评估").click();
    await expect(button(page, "重新核对评估")).toBeVisible();
    const {form, version} = await api(page, path + "/reviews/form", {startDate:start, symptoms:false});
    await api(page, path + "/reviews", {
      expectedVersion:version, startDate:start, week:1, reviewMd:DECLARATION + "\n\n其他设备的记录",
      reviewJson:buildReviewRecord(form, {"habits.散步":2, "habits.冥想":5, trainings:4, symptoms:false}),
    });
    for (let i = 0; i < 2; i++) {
      if (i === 1) await page.route("**" + path + "/reviews/form", route => route.abort(), {times:1});
      await button(page, "先回原周核对").click();
      if (i === 1) {
        const [read] = await Promise.all([
          page.waitForRequest(r => r.url().endsWith("/reviews/form")),
          button(page, "重新读取复盘").click(),
        ]);
        expect(read.postDataJSON().startDate).toBe(start);
      }
      const changes = page.getByRole("alert").filter({hasText:"本页填写"});
      await expect(changes).toContainText(note);
      await expect(changes).toContainText("其他设备的记录");
      await expect(changes.getByRole("button")).toHaveCount(0);
      await expect(page.locator("#rv-md")).toBeDisabled();
      await button(page, "继续核对评估").click();
      await expect(button(page, "重新核对评估")).toBeEnabled();
    }
    expect(writes).toEqual(["/assessments", "/reviews"]);
  } finally { await srv.close(); }
});

for (const width of [320, 360, 390]) {
  test(`手机网页 ${width} 宽首屏能做掌握评估，选填不挡下一步，改选后保存按钮写清去向`, async ({page}) => {
    const srv = await startLiveTestServer();
    try {
      await page.setViewportSize({ width, height:width === 320 ? 720 : 800 });
      const {writes} = await open(page,srv,{nextDay:true});
      await onScreen(button(page,"去做掌握评估"));
      const extra = page.locator("summary").filter({hasText:"动作表现 · 选填"});
      const spare = page.locator('[data-review-field$=".spare"] input').first();
      await expect(extra).toBeVisible();
      await expect(spare).toBeHidden();
      await button(page,"先填本周复盘").click();
      await expect(page.locator("#rv-tr")).toBeFocused();
      await fill(page,4);
      await later(page).click();
      await expect(button(page,"只保存本周复盘")).toBeEnabled();
      await extra.click();
      await spare.fill("0");
      await extra.click();
      await expect(button(page,"只保存本周复盘")).toBeDisabled();
      await button(page,"去第一项未填").click();
      await expect(page.locator('[data-review-field$=".allAtTop"] button').first()).toBeFocused();
      await extra.click();
      await button(page,"返回做掌握评估").click();
      await button(page,"不保存评估，回原周复盘").click();
      await expect(spare).toBeVisible();
      await expect(spare).toHaveValue("0");
      await spare.clear();
      await extra.click();
      await assess(page);
      await saveAssessment(page);
      await checkDraft(page,4);
      await repeat(page).click();
      await expect(button(page,"保存并重练第 1 周")).toBeEnabled();
      await advance(page).click();
      await expect(button(page,"保存并进入第 2 周")).toBeEnabled();
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
      expect(writes).toEqual(["/assessments"]);
    } finally { await srv.close(); }
  });
}

test("等评估回执时补传不适，原周保留提醒且不开放就医日期修改，查明后可继续核对", async ({page}) => {
  const srv = await startLiveTestServer();
  try {
    const {writes, path, id} = await open(page, srv, {nextDay:true});
    await fill(page,4);
    await assess(page);
    await page.route("**" + path + "/assessments", async route => {
      if (route.request().method() !== "POST") return route.continue();
      expect((await route.fetch()).status()).toBe(201);
      await route.abort();
    });
    await button(page,"保存掌握评估").click();
    await expect(button(page,"重新核对评估")).toBeVisible();
    await api(page, "/api/mobile/day-events", {profileId:id,offline:true,event:{
      schema:DAY_FORMAT,id:"pending-sample",date:end,decision:"今天不练",medical:true,
      symptoms:{pain:false,dizzy:false,chest:true}
    }});
    await button(page,"先回原周核对").click();
    await expect(page.getByText("掌握评估待核实，原周仅供核对")).toBeVisible();
    await expect(page.locator("#day-overview")).toContainText("请保持暂停");
    await expect(page.locator("#day-medical input")).toHaveCount(0);
    await expect(advance(page)).toBeDisabled();
    await button(page,"继续核对评估").click();
    await button(page,"重新核对评估").click();
    await button(page,"回到复盘定下一周").click();
    await expect(page.locator("#day-medical input[type=date]")).toBeVisible();
    await expect(page.getByText("有 · 记录里写了，不能取消")).toBeVisible();
    await expect(advance(page)).toBeDisabled();
    expect(writes).toEqual(["/assessments"]);
  } finally { await srv.close(); }
});

test("评估写入后补传动作受限，丢回执重查仍显示原答案，回原周按新限制处理", async ({page}) => {
  const srv = await startLiveTestServer();
  try {
    const {id, path, writes} = await open(page, srv);
    const pub = await api(page,path + "/courses/publish",{week:1,day:"A"});
    const c = pub.envelope.course;
    await page.reload();
    await button(page,"评估与复盘").click();
    await fill(page,4);
    await assess(page);
    await page.route("**" + path + "/assessments", async route => {
      if (route.request().method() !== "POST") return route.continue();
      expect((await route.fetch()).status()).toBe(201);
      await route.abort();
    });
    await button(page,"保存掌握评估").click();
    await expect(button(page,"重新核对评估")).toBeVisible();
    await api(page,"/api/mobile/sessions",{profileId:id, courseRecordId:pub.id, courseSnapshotHash:pub.snapshotHash,
      session: {schema:"yangxia.session" + "/1",course:{id:c.id,name:c.name,source:c.source},
        startedAt:"2026-11-07T01:00:00.000Z",endedAt:"2026-11-07T01:20:00.000Z",
        items:[{exercise:c.blocks[0].items[0].exercise,setsPlanned:2,setsDone:2,feel:"做不到下限或后面几下变形"}],
        feeling:"正好",symptoms:{pain:false,dizzy:false,chest:false}}});
    await button(page,"重新核对评估").click();
    await expect(page.locator(".ms-verdict")).toContainText("结论：掌握");
    await expect(page.locator(".ms-verdict")).toContainText("新记录");
    await expect(page.locator('.ms-yn .yes[aria-pressed="true"]')).toHaveCount(4);
    await button(page,"回原周核对").click();
    await expect(page.getByText(/培训评估与最新练习记录不一致/)).toBeVisible();
    await expect(page.locator(".review-page")).not.toContainText('"blocked"');
    await button(page,"这一周练了几次，使用本页填写").click();
    await expect(page.locator("#rv-tr")).toHaveValue("4");
    await expect(advance(page)).toBeDisabled();
    await button(page,"重新做掌握评估").click();
    await expect(page.locator('.ms-item.locked .no')).toHaveAttribute("aria-pressed","true");
    await expect(page.locator('.ms-item.locked .yes')).toBeDisabled();
    expect(writes).toEqual(["/assessments"]);
  } finally { await srv.close(); }
});

test("掌握评估表读取失败可重读，提交前另一设备改过档案时提示回原周，不要求刷新丢稿",async({page})=>{
  const srv = await startLiveTestServer();
  try {
    const {path,id,writes} = await open(page,srv,{nextDay:true});
    await fill(page,4);
    await page.route("**"+path+"/assessments/form?**",route=>route.abort(),{times:1});
    await button(page,"去做掌握评估").click();
    await button(page,"重新读取评估记录").click();
    await expect(page.locator("#ms-date")).toBeVisible();
    await button(page,"不保存评估，回原周复盘").click();
    await checkDraft(page,4);
    await assess(page);
    await api(page,"/api/mobile/day-events",{profileId:id,offline:true,event:{
      schema:DAY_FORMAT,id:"before-submit",date:end,decision:"今天不练",
      symptoms:{pain:true,dizzy:false,chest:false}}});
    const [response]=await Promise.all([
      page.waitForResponse(r=>r.url().endsWith(path+"/assessments")&&r.request().method()==="POST"),
      button(page,"保存掌握评估").click(),
    ]);
    expect(response.status()).toBe(409);
    const alert=page.getByRole("alert").filter({hasText:"本次评估未保存"});
    await expect(alert).toBeVisible();
    await expect(alert).not.toContainText("刷新后重试");
    await expect(button(page,"保存掌握评估")).toHaveCount(0);
    await button(page,"回原周核对变化").click();
    await expect(page.getByLabel("核对哪一周")).toHaveValue(start);
    await expect(page.locator("#rv-md")).toHaveValue(note);
    await expect(page.getByText("有 · 记录里写了，不能取消")).toBeVisible();
    await expect(advance(page)).toBeDisabled();
    expect(writes).toEqual(["/assessments"]);
  } finally { await srv.close(); }
});

test("只读核对时另一设备重练，重新读取仍指定原周，不能跳到下一遍",async({page})=>{
  const srv = await startLiveTestServer();
  try {
    const {path} = await open(page,srv,{nextDay:true});
    await fill(page,4);
    await assess(page);
    await page.route("**"+path+"/assessments",route=>route.request().method()==="POST"?route.abort():route.continue());
    await button(page,"保存掌握评估").click();
    await button(page,"先回原周核对").click();
    await expect(page.locator("#rv-md")).toHaveValue(note);
    const {form,version}=await api(page,path+"/reviews/form",{startDate:start,symptoms:false});
    await api(page,path+"/reviews",{expectedVersion:version,startDate:start,week:1,next:"repeat",
      reviewJson:buildReviewRecord(form,{"habits.散步":2,"habits.冥想":5,trainings:4,symptoms:false}),
      reviewMd:DECLARATION+"\n\n其他设备保存的原周"});
    await page.evaluate(()=>window.dispatchEvent(new Event("focus")));
    const [req]=await Promise.all([
      page.waitForRequest(r=>r.url().endsWith("/reviews/form")),
      button(page,"重新读取原周记录").click()
    ]);
    expect(req.postDataJSON().startDate).toBe(start);
    await expect(page.getByText(/已回填第 1 版/)).toBeVisible();
    await expect(page.getByLabel("核对哪一周")).toHaveValue(start);
    await expect(page.locator("#rv-md")).toBeDisabled();
    await expect(page.locator("#rv-md")).toHaveValue(DECLARATION+"\n\n其他设备保存的原周");
    await expect(page.getByRole("alert",{name:"原周未保存的填写"})).toContainText(note);
    await expect(button(page, "继续核对评估")).toBeEnabled();
  } finally {await srv.close()}
});

test("评估期间另一设备已推进，旧填写只读对照，放弃后核对的是原周", async ({page}) => {
  const srv = await startLiveTestServer();
  try {
    const { path, writes } = await open(page, srv, { ordinary: true, nextDay: true });
    await page.locator("summary").filter({ hasText: "看记录或补充实际次数" }).click();
    await page.locator("summary").filter({ hasText: "动作表现和复盘正文" }).click();
    await fill(page, 3);
    await later(page).click();
    await page.getByRole("tab", { name: "评估", exact: true }).click();
    await expect(page.getByRole("heading", { name: "入门评估", exact: true })).toBeVisible();
    const { form, version } = await api(page, path + "/reviews/form", { startDate: start, symptoms: false });
    const stored = DECLARATION + "\n\n另一台设备已存复盘";
    await api(page, path + "/reviews", {
      expectedVersion: version, startDate: start, week: 1, next: "advance", reviewMd: stored,
      reviewJson: buildReviewRecord(form, { "habits.散步": 2, "habits.冥想": 5, trainings: 4, symptoms: false }),
    });
    writes.length = 0;
    await back(page).click();
    const compare = page.getByRole("alert", { name: "原周未保存的填写" });
    await expect(compare).toContainText(start);
    await expect(compare).toContainText(note);
    await expect(compare).toContainText(/散步.*· 6/);
    await expect(page.getByLabel("核对哪一周")).toBeDisabled();
    await expect(walk(page)).toBeDisabled();
    await expect(walk(page)).toHaveValue("2");
    await expect(page.locator("#rv-md")).toHaveValue(stored);
    await expect(button(page, "预览更正")).toBeDisabled();
    page.once("dialog", d => d.dismiss());
    await button(page, "放弃原周草稿").click();
    await expect(compare).toContainText(note);
    page.once("dialog", d => d.accept());
    await button(page, "放弃原周草稿").click();
    await expect(compare).toHaveCount(0);
    await expect(page.getByLabel("核对哪一周")).toHaveValue(start);
    await expect(page.locator("#rv-md")).toHaveValue(stored);
    await page.getByLabel("核对哪一周").selectOption("2026-11-09");
    await expect(walk(page)).toHaveValue("");
    await expect(page.locator("#rv-md")).toHaveValue("");
    expect(writes).toEqual([]);
  } finally { await srv.close(); }
});

async function retainedWeek(page: Page, srv: Server, path: string) {
  for (const date of ["2026-11-09", "2026-11-16", "2026-11-23", "2026-11-30"]) {
    srv.setNow(new Date(date + "T10:00:00Z"));
    await api(page, "/api/auth/login", { username: "admin", password, kind: "web" });
    if (date === "2026-11-30") break;
    const { form, version } = await api(page, path + "/reviews/form", { symptoms: false });
    await api(page, path + "/reviews", { expectedVersion: version, startDate: form.start, week: 1,
      next: date === "2026-11-23" ? "advance" : "repeat",
      reviewJson: buildReviewRecord(form, { "habits.散步": 5, "habits.冥想": 5, trainings: 4, symptoms: false }),
      reviewMd: DECLARATION + "\n\n第 1 周" });
  }
  await page.reload();
  await button(page, "评估与复盘").click();
  await expect(page.getByText("保留培训期提示", { exact: true })).toBeVisible();
  await expect(button(page, "去做掌握评估")).toHaveCount(0);
  await page.locator("summary").filter({ hasText: "看记录或补充实际次数" }).click();
  await page.locator("summary").filter({ hasText: "动作表现和复盘正文" }).click();
  await fill(page, 4);
}

test("保留培训提示的后续周可以只保存，回来后明确确认进入第 3 周，回读后安排下一练",async({page})=>{
  const srv = await startLiveTestServer();
  try {
    const {path} = await open(page,srv,{nextDay:true});
    await retainedWeek(page, srv, path);
    await later(page).click();
    await expect(button(page,"只保存本周复盘")).toBeDisabled();
    await page.getByRole("group",{name:/这一周的稳态有氧/}).getByRole("button",{name:"否"}).click();
    await saveOnly(page);
    await expect(page.getByLabel("核对哪一周")).toHaveValue("2026-11-23");
    await expect(page.getByRole("group",{name:/这一周的稳态有氧/}).getByRole("button",{name:"否"})).toHaveAttribute("aria-pressed", "true");
    await page.getByRole("button",{name:/重练第 2 周/}).click();
    await expect(button(page,"确认重练第 2 周")).toBeEnabled();
    await page.getByRole("button",{name:/进入第 3 周/}).click();
    await button(page,"确认进入第 3 周").click();
    const receipt = page.locator(".review-receipt");
    await expect(receipt).toContainText("进入第 3 周 · 2026-11-30 至 2026-12-06");
    await expect(receipt).toContainText("保留开头呼吸练习、全程领呼吸和动作讲解");
    await button(page, "安排下一练").click();
    await expect(page.getByRole("region", { name: "安排下一练" })).toContainText("2026-11-30");
    expect((await api(page, path+"/schedule")).calendar.published).toEqual([]);
  } finally {await srv.close()}
});

test("保留教学原周复盘重练丢回执，按起日核对，不重发或重做掌握评估", async ({ page }) => {
  const srv = await startLiveTestServer();
  try {
    const { path, writes } = await open(page,srv,{nextDay:true});
    await retainedWeek(page, srv, path);
    writes.length = 0;
    await page.getByRole("group",{name:/这一周的稳态有氧/}).getByRole("button",{name:"否"}).click();
    await page.getByRole("button",{name:/重练第 2 周/}).click();
    await page.route("**" + path + "/reviews", async route => {
      expect((await route.fetch()).ok()).toBe(true);
      await route.abort();
    });
    await button(page, "保存并重练第 2 周").click();
    await button(page, "重新核对原周").click();
    const receipt = page.locator(".review-receipt");
    await expect(receipt).toContainText("重练第 2 周 · 2026-11-30 至 2026-12-06");
    await expect(receipt).toContainText("不再做掌握评估");
    await expect(button(page,"安排下一练")).toBeVisible();
    expect(writes).toEqual(["/reviews"]);
  } finally { await srv.close(); }
});

test("后续周填写时另一端已存原周，保留本页输入逐项核对，不套用旧方向", async ({ page }) => {
  const srv = await startLiveTestServer();
  try {
    const { path, writes } = await open(page, srv, { nextDay: true });
    await retainedWeek(page, srv, path);
    await page.getByRole("group", { name: /这一周的稳态有氧/ }).getByRole("button", { name: "否" }).click();
    await page.getByRole("button", { name: /进入第 3 周/ }).click();
    const { form, version } = await api(page, path + "/reviews/form", { symptoms: false });
    await api(page, path + "/reviews", {
      expectedVersion: version, startDate: form.start, week: 2,
      reviewMd: DECLARATION + "\n\n另一端录入",
      reviewJson: buildReviewRecord(form, { "habits.散步": 3, "habits.冥想": 5, trainings: 4, steadyCheck: false, symptoms: false }),
    });
    writes.length = 0;
    await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    await button(page, "核对原周并保留填写").click();
    await expect(page.getByLabel("核对哪一周")).toHaveValue("2026-11-23");
    const compare = page.getByRole("alert").filter({ hasText: "本页填写" });
    await expect(compare).toContainText("另一端录入");
    await expect(compare).toContainText(note);
    await expect(page.locator(".next-opt[aria-pressed=true]")).toHaveCount(0);
    await compare.getByRole("button", {name:/散步.*用最新记录/}).click();
    await compare.getByRole("button", {name:/使用本页填写/}).click();
    await expect(walk(page)).toHaveValue("3");
    await expect(page.locator("#rv-md")).toHaveValue(note);
    expect(writes).toEqual([]);
  } finally { await srv.close(); }
});

for (const [day, trainings, needsEnd] of [[29, 4, true], [29, 0, false], [30, 0, true]] as const)
test(`暂停的末周 · 11 月 ${day} 日暂停，原周 ${trainings} 练，保存后只指向${needsEnd ? "段末" : "恢复"}`, async ({page}) => {
  const srv = await startLiveTestServer();
  try {
    const {path, writes} = await open(page, srv, {ordinary:true, nextDay:true});
    for (const [i, date] of ["2026-11-09","2026-11-16","2026-11-23"].entries()) {
      srv.setNow(new Date(date + "T10:00:00Z"));
      await api(page, "/api/auth/login", { username:"admin",password,kind:"web" });
      const {form,version} = await api(page, path+"/reviews/form", {symptoms:false});
      await api(page,path+"/reviews", {expectedVersion:version,startDate:form.start,week:i+1,next:"advance",
        reviewJson:buildReviewRecord(form,{"habits.散步":5,"habits.冥想":5,trainings:4,symptoms:false,steadyCheck:false}),
        reviewMd:DECLARATION+"\n\n原周已核实"});
    }
    const date = "2026-11-" + day;
    srv.setNow(new Date(date + "T10:00:00Z"));
    await api(page, "/api/auth/login", { username:"admin",password,kind:"web" });
    const cal = await api(page, path+"/schedule");
    await api(page, path + "/calendar", {action:"pause", date, confirmReplace:true,
      expectedVersion:cal.version,templateHash:cal.templateHash});
    srv.setNow(new Date("2026-11-30T10:00:00Z"));
    await api(page, "/api/auth/login", { username:"admin",password,kind:"web" });
    writes.length = 0;
    await page.reload();
    await button(page,"评估与复盘").click();
    await expect(page.getByLabel("核对哪一周")).toHaveValue("2026-11-23");
    await fill(page,trainings);
    await expect(button(page,"到排课中心核对恢复条件")).toHaveCount(0);
    await button(page,"只保存本周复盘").click();
    await expect(page.locator(".review-receipt")).toContainText("计划仍暂停");
    expect((await api(page,path+"/reviews/form", {})).pauseNeedsEnd).toBe(needsEnd);
    expect((await api(page,path+"/next-segment")).current.pauseNeedsEnd).toBe(needsEnd);
    if (needsEnd) {
      await expect(button(page,"到排课中心核对恢复条件")).toHaveCount(0);
      await button(page,"核对段末和下一段").click();
      await expect(button(page,"去做段末评估")).toBeInViewport();
    } else {
      await expect(button(page,"到排课中心核对恢复条件")).toBeVisible();
      await expect(button(page,"核对段末和下一段")).toHaveCount(0);
      await expect(button(page,"去做段末评估")).toHaveCount(0);
      await button(page,"查看原周记录").click();
      await expect(button(page,"到排课中心核对恢复条件")).toBeVisible();
      await expect(button(page,"去做段末评估")).toHaveCount(0);
      await page.getByRole("tab",{name:"评估",exact:true}).click();
      await page.getByRole("tab",{name:"段末",exact:true}).click();
      await expect(page.locator(".end-assessment")).toContainText("回原周核对恢复条件");
      await expect(button(page,"查看下一段安排")).toHaveCount(0);
      await expect(button(page,"保存段末评估")).toHaveCount(0);
      await button(page,"回原周核对").click();
      await expect(button(page,"到排课中心核对恢复条件")).toBeVisible();
    }
    expect(writes).toEqual(["/reviews"]);
    const { calendar } = await api(page,path+"/schedule");
    expect(calendar.paused).toBe(true);
    if (!needsEnd) expect(calendar.resumeIssues).toEqual([]);
    else expect(calendar.resumeIssues.join()).toContain("请先办理段末");
    if (day === 30) {
      // 原周证据未变，第八天另有停练记录时先处理新限制，不能照搬先做段末的旧提示。
      await api(page, "/api/mobile/day-events", {profileId:path.split("/").at(-1), offline:true, event:{
        schema:DAY_FORMAT, id:"after-pause", date, decision:"今天不练", symptoms:{pain:true,dizzy:false,chest:false},
      }});
      expect((await api(page,path+"/reviews/form", {})).pauseNeedsEnd).toBe(false);
      expect((await api(page,path+"/next-segment")).current.pauseNeedsEnd).toBe(false);
      expect((await api(page,path+"/schedule")).calendar.resumeIssues.join()).not.toContain("请先办理段末");
    }
  } finally { await srv.close(); }
});

for (const mode of ["提交被拒","取消","顶栏","打开前更新"] as const) test("排课待办直入后另一设备安排重练，仍返回原遍 · " + mode,async({page})=>{
  const srv = await startLiveTestServer();
  try {
    const {path} = await open(page,srv,{nextDay:true});
    await button(page,"排课中心").click();
    const entry=page.locator(".schedule-task").filter({hasText:"培训周未见掌握评估"}).first();
    await expect(entry).toBeAttached();
    if(!await entry.isVisible()) await page.locator(".schedule-status summary").first().click();
    if (mode !== "打开前更新") {
      await entry.getByRole("button").click();
      await answerMastery(page);
    }
    await expect(page.getByText(/本页填写已带回|复盘还没保存/)).toHaveCount(0);
    const {form,version}=await api(page,path+"/reviews/form",{startDate:start,symptoms:false});
    await api(page,path+"/reviews",{expectedVersion:version,startDate:start,week:1,next:"repeat",
      reviewJson:buildReviewRecord(form,{"habits.散步":4,"habits.冥想":5,trainings:4,symptoms:false}),
      reviewMd:DECLARATION+"\n\n原遍已保存"});
    if (mode === "提交被拒") {
      await button(page,"保存掌握评估").click();
      await expect(page.getByText(/本次评估未保存/)).toBeVisible();
    }
    if (mode === "打开前更新") {
      await entry.getByRole("button").click();
      await expect(button(page,"回原周核对变化")).toBeVisible();
      await expect(button(page,"保存掌握评估")).toHaveCount(0);
    }
    const go = mode === "顶栏" ? back(page) : button(page,mode === "取消" ? "不保存评估，回原周复盘" : "回原周核对变化");
    const [req]=await Promise.all([page.waitForRequest(r=>r.url().endsWith("/reviews/form")),go.click()]);
    expect(req.postDataJSON().startDate).toBe(start);
    await expect(page.getByLabel("核对哪一周")).toHaveValue(start);
    await expect(page.locator("#rv-md")).toHaveValue(DECLARATION+"\n\n原遍已保存");
  } finally {await srv.close()}
});

for (const changed of [false,true]) test("已存原周补传不适后可单独更正，不强迫重练" + (changed ? "，另有锁定变化再重评" : ""),async({page})=>{
  const srv = await startLiveTestServer();
  try {
    const {id,path} = await open(page,srv);
    const pub = await api(page,path+"/courses/publish",{week:1,day:"A"});
    const c = pub.envelope.course;
    const reopen = async () => {
      await page.reload();
      await button(page,"评估与复盘").click();
      await expect(page.getByLabel("核对哪一周")).toHaveValue(start);
    };
    await reopen();
    await fill(page,4);
    await assess(page);
    await saveAssessment(page);
    await saveOnly(page);
    if (changed) {
      await api(page,"/api/mobile/sessions",{profileId:id,courseRecordId:pub.id,courseSnapshotHash:pub.snapshotHash,
        session:{schema:"yangxia.session"+"/1",course:{id:c.id,name:c.name,source:c.source},
          startedAt:"2026-11-07T01:00:00.000Z",endedAt:"2026-11-07T01:20:00.000Z",
          items:[{exercise:c.blocks[0].items[0].exercise,setsPlanned:2,setsDone:2,feel:"做不到下限或后面几下变形"}],
          feeling:"正好",symptoms:{pain:true,dizzy:false,chest:false}}});
    } else await api(page,"/api/mobile/day-events",{profileId:id,offline:true,event:{
      schema:DAY_FORMAT,id:"late-original",date:end,decision:"今天不练",symptoms:{pain:true,dizzy:false,chest:false}}});
    await reopen();
    await expect(page.getByText("有 · 记录里写了，不能取消")).toBeVisible();
    await expect(advance(page)).toBeDisabled();
    await expect(later(page)).toBeEnabled();
    await later(page).click();
    await button(page,"只保存本周复盘").click();
    await expect(button(page,"确认更正并保存")).toBeEnabled();
    await expect(page.getByText(/本次将作废 [0-9]+ 条课程记录/)).toBeVisible();
    await expect(page.locator(".review-page")).not.toContainText('"blocked"');
    await button(page,"确认更正并保存").click();
    await expect(page.getByText(/已回填第 2 版/)).toBeVisible();
    const read = () => api(page,path+"/reviews/form",{startDate:start});
    expect(await read()).toMatchObject({historical:false,saved:{record:{symptoms:true,trainings:4}},
      history:[{record:{symptoms:false,trainings:4}}]});
    await expect(advance(page)).toBeDisabled();
    if (changed) {
      await expect(button(page,"去选下一步")).toHaveCount(0);
      await expect(button(page,"去第一项未填")).toHaveCount(0);
      await button(page,"重新做掌握评估").click();
      await expect(page.locator(".ms-item.locked .no")).toHaveAttribute("aria-pressed","true");
      for(const q of await page.locator(".ms-item:not(.locked) .yes").all()) await q.click();
      await saveAssessment(page);
      await expect(page.getByLabel("核对哪一周")).toHaveValue(start);
      await expect(advance(page)).toBeDisabled();
      await expect(button(page,"重新做掌握评估")).toHaveCount(0);
    }
    await expect(repeat(page)).toBeEnabled();
    await repeat(page).click();
    await button(page,"确认重练第 1 周").click();
    await expect(page.locator(".review-page .banner.ok")).toContainText(/重来一次.*第 2 遍/);
    expect((await read()).weeks).toMatchObject([{start,week:1},{start:"2026-11-09",week:1}]);
  } finally {await srv.close()}
});
