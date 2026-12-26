import { dirname, join } from "node:path";
import { expect, test, type Page } from "@playwright/test";
import { ASSESS_FORMAT, buildReviewRecord, DAY_FORMAT, DECLARATION } from "@yangxia/course-core";
import { openDatabase } from "../../server/src/db/database.ts";
import { api } from "./api.ts";
import { startLiveTestServer } from "./server.ts";
import { createByApi } from "./wizard.ts";

const pwd = "AdminPass123!";
const day = (n: number) => new Date(Date.UTC(2026, 10, 2 + n)).toISOString().slice(0, 10);
const button = (page: Page, name: string) => page.getByRole("button", { name, exact: true });
type Server = Awaited<ReturnType<typeof startLiveTestServer>>;
const originalMd = DECLARATION + "\n\n本周按实际填写";

// 用本例独占的临时服务走到第一次段末。更正、补核、回读和历史均从手机宽度网页办理。
async function seed(page: Page, srv: Server, counts = [4, 4, 4, 4], copies = 1, managed = false) {
  await page.setViewportSize({ width: 360, height: 800 });
  await page.goto(srv.baseUrl);
  for (const [key, value] of [["setupCode", srv.setupCode], ["password", pwd], ["confirmPassword", pwd]])
    await page.locator(`input[name="${key}"]`).fill(value);
  await button(page, "创建管理员并进入").click();
  await expect(page.getByRole("heading", { name: "尚未建立或选择档案" })).toBeVisible();
  const answers = { stage: "18–39 岁", venue: "home", product: "18-39岁-居家版" };
  const items = (await api(page, "/api/intake/form", answers)).form.screening.items as string[];
  const { id } = await createByApi(page, api, "/api/profiles/from-intake", {
    isManaged: managed,
    input: { answers: { ...answers, screening: Object.fromEntries(items.map(k => [k, "否"])), conditions: { 高血压: false } },
      startDate: day(0), timezone: "Asia/Shanghai", code: "原周甲", wake: "07:00", birth: "1995-05", body: "不记", choices: ["table-row"] },
    initialAssessment: { schema: ASSESS_FORMAT, date: day(0), kind: "入门", base: 2, tests: [{ id: "pushup-test", level: 2, value: 8 }] },
  });
  const path = "/api/profiles/" + id;
  for (let week = 1; week <= 4; week++) {
    srv.setNow(new Date(day(week * 7) + "T03:00:00Z"));
    await api(page, "/api/auth/login", { username: "admin", password: pwd, kind: "web" });
    const { form, version } = await api(page, path + "/reviews/form", {});
    const reviewJson = buildReviewRecord(form, { trainings: counts[week - 1], symptoms: false,
      "habits.散步": 5, "habits.冥想": 5, steadyCheck: false });
    await api(page, path + "/reviews", { startDate: form.start, week, expectedVersion: version, reviewJson,
      reviewMd: originalMd, next: week === 4 ? "end" : "advance" });
  }
  for (let i = 0; i < copies; i++) {
    await api(page, path + "/assessments", { record: { kind: "段末", date: day(28), segment: 1, schema: ASSESS_FORMAT,
      tests: [{ id: "pushup-test", level: 2, value: 8 + i }, { id: "bike-test", mode: i ? "间歇轮数" : "稳态分钟", value: i ? 3 : 20 }] } });
  }
  return { id, path };
}

async function open(page: Page, conflict = false) {
  await page.reload();
  await page.getByRole("button", { name: /^评估与?复盘$/ }).click();
  if (!conflict) await button(page, "展开这一周的复盘").click();
  await expect(page.getByLabel("核对哪一周")).toHaveValue(day(21));
}

const update = "确认更正并更新段末结论";
const receipt = (page: Page) => page.locator(".review-receipt");

test("家庭代管补传后原周保留不适提醒，收起选填动作，核对后显示结果", async ({page}) => {
  const srv = await startLiveTestServer();
  try {
    const {id} = await seed(page,srv,undefined,1,true);
    await api(page, "/api/mobile/day-events", { profileId:id, offline:true, event: {
      schema: DAY_FORMAT, id:"late-managed",date:day(27),decision:"今天不练",symptoms:{pain:true,dizzy:false,chest:false},
    } });
    await page.reload();
    await button(page,"去核对周复盘").click();
    await expect(page.getByLabel("核对哪一周")).toHaveValue(day(21));
    await expect(page.getByText("有 · 记录里写了，不能取消")).toBeVisible();
    await expect(page.locator("body")).not.toContainText("conclusion");
    await expect(page.getByText("动作表现和复盘正文 · 选填")).toBeVisible();
    await expect(page.getByText(/还剩几次余力/).first()).not.toBeVisible();
    await button(page,"预览更正").click();
    await button(page,update).click();
    await expect(receipt(page)).toContainText("复盘已更正，段末结论已更新");
    await expect(receipt(page).getByRole("heading")).toBeInViewport();
    await expect(page.getByRole("group",{name:"开法"})).not.toBeVisible();
    await button(page,"核对下一段的条件和限制").click();
    await expect(page.locator(".ns-card")).toContainText("本段有不适记录，按原规则不进阶");
    await expect(page.locator(".ns-card")).not.toContainText("完成 12–13 练");
  } finally {await srv.close();}
});

for (const late of [false, true]) test(`已存同日两份段末，${late ? "补传不适后丢回执" : "本人主动补记不适"}，只核对本次更正`, async ({ page }) => {
  const srv = await startLiveTestServer();
  try {
    const { id, path } = await seed(page, srv, undefined, 2);
    if (late) await api(page, "/api/mobile/day-events", { profileId: id, offline: true, event: {
      schema: DAY_FORMAT, id: "late-original", date: day(27), decision: "今天不练", symptoms: { pain: true, dizzy: false, chest: false },
    } });
    await open(page, late);
    if (late) await expect(page.getByText("有 · 记录里写了，不能取消")).toBeVisible();
    else {
      await page.getByRole("group", { name: "开法" }).getByRole("button", { name: /进稳定期/ }).click();
      await page.getByRole("group", { name: "有没有疼痛、头晕、胸闷" }).getByRole("button", { name: "有", exact: true }).click();
      await expect(page.getByRole("button", { name: /照规则核对后开第 2 段/ })).toBeDisabled();
    }
    let writes = 0, previews = 0, assessments = 0, wrong = true;
    page.on("request", req => {
      if (req.url().endsWith(path + "/assessments") && req.method() === "POST") assessments++;
    });
    await page.route("**" + path + "/reviews", async route => {
      const body = route.request().postDataJSON();
      expect(body.next).toBeUndefined();
      expect(body.repeatInstead).toBe(false);
      expect(body.reviewJson.symptoms).toBe(true);
      if (body.preview) { previews++; return route.continue(); }
      writes++;
      const response = await route.fetch();
      expect(response.status()).toBe(201);
      return late ? route.abort() : route.fulfill({ response });
    });
    if (late) await page.route("**" + path + "/reviews/form", async route => {
      if (!writes || !wrong) return route.continue();
      const response = await route.fetch();
      const json = await response.json();
      json.endReceipt.operationId = "another-operation";
      await route.fulfill({ response, json });
    });
    await button(page, "预览更正").click();
    await expect(button(page, update)).toBeEnabled();
    await expect(page.getByText(/不能再按原段末结论进入稳定期/)).toBeVisible();
    await expect(page.getByText(/2026-11-30 的段末评估 · 添装备 → 原样/)).toHaveCount(2);
    expect(writes).toBe(0);
    await button(page, update).click();
    if (late) {
      await button(page, "核对保存结果").click();
      await expect(page.getByText(/段末办理编号与本次更正不符/)).toBeVisible();
      await expect(receipt(page)).toHaveCount(0);
      wrong = false;
      await button(page, "核对保存结果").click();
    }
    await expect(receipt(page)).toContainText("复盘已更正，段末结论已更新");
    await expect(page.getByRole("button", { name: /进稳定期/ })).toHaveCount(0);
    expect({ writes, previews, assessments }).toEqual({ writes: 1, previews: 1, assessments: 0 });
    await button(page, "查看原周记录").click();
    await expect(page.getByText(/已回填第 2 版/)).toBeVisible();
    await page.getByRole("tab", { name: "评估", exact: true }).click();
    await page.getByRole("tab", { name: "段末", exact: true }).click();
    await page.getByText("查看本段已存评估与复盘汇总").click();
    const history = page.locator(".end-assessment details").filter({ has: page.locator("summary").filter({ hasText: "查看原件与 1 次修订" }) });
    await expect(page.getByText(/查看原件与 1 次修订/)).toHaveCount(2);
    for (const item of await page.getByText(/查看原件与 1 次修订/).all()) await item.click();
    await expect(history.first()).toContainText("原始评估 · " + day(28));
    await expect(page.getByText(/原复盘周 · 2026-11-23 至 2026-11-29/)).toHaveCount(2);
    await expect(page.getByText("俯卧撑 · 第 2 级 · 8 次")).toBeVisible();
    await expect(page.getByText("俯卧撑 · 第 2 级 · 9 次")).toBeVisible();
    await expect(page.getByText("单车 · 稳态 · 20 分钟")).toBeVisible();
    await expect(page.getByText("单车 · 间歇 · 3 轮")).toBeVisible();
    await expect(page.getByText("当前采用", { exact: true })).toHaveCount(1);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  } finally { await srv.close(); }
});

for (const [received, otherWrites] of [[true,1],[false,1],[false,2]] as const)
test(`本次更正${received ? "丢回执" : "未送达"}，重读前另一端更正 ${otherWrites} 次`, async ({ page }) => {
  const srv = await startLiveTestServer();
  try {
    const { path } = await seed(page, srv, [4, 4, 4, 3]);
    await open(page);
    await page.getByText(/看记录或补充实际次数/).click();
    await page.locator("#rv-tr").fill("2");
    let writes = 0, operationId = "";
    await page.route("**" + path + "/reviews", async route => {
      const body = route.request().postDataJSON();
      if (body.preview) {
        const response = await route.fetch();
        operationId = (await response.json()).preview.endRevision.operationId;
        return route.fulfill({ response });
      }
      writes++;
      let expectedVersion = body.expectedVersion;
      if (received) {
        const saved = await route.fetch();
        expect(saved.status()).toBe(201);
        expectedVersion = (await saved.json()).version;
      }
      // 独立的更正也逐次经过服务端预览与确认。最终原周内容及结论均与本地提交不同。
      for (const trainings of otherWrites === 1 ? [1] : [4, 1]) {
        const change = { ...body, expectedVersion, reviewJson: { ...body.reviewJson, trainings }, confirmation: undefined };
        const preview = await route.fetch({ postData: { ...change, preview: true } });
        expect(preview.ok()).toBe(true);
        const confirmation = (await preview.json()).preview.confirmation;
        const saved = await route.fetch({ postData: { ...change, confirmation } });
        expect(saved.status()).toBe(201);
        expectedVersion = (await saved.json()).version;
      }
      return route.abort();
    });
    await button(page, "预览更正").click();
    await button(page, "确认更正并保存").click();
    const [read] = await Promise.all([
      page.waitForRequest(req => req.url().endsWith(path + "/reviews/form") && !!req.postDataJSON().receiptOperationId),
      button(page, "核对保存结果").click(),
    ]);
    expect(read.postDataJSON()).toEqual({ startDate: day(21), receiptOperationId: operationId });
    if (received) {
      await expect(receipt(page)).toContainText("本次已保存，此后档案已有变化");
      await expect(receipt(page).getByRole("button")).toHaveCount(1);
      await button(page, "查看原周记录").click();
      await expect(page.locator("#rv-tr")).toHaveValue("1");
    } else {
      await expect(page.getByText(/未查到本次办理编号/)).toBeVisible();
      await expect(page.getByText(`刚取回第 ${otherWrites + 1} 版。原复盘记录训练 1 次`,{exact:false})).toBeVisible();
      await expect(page.locator("#rv-tr")).toHaveValue("2");
      await expect(page.locator("#rv-tr")).toBeDisabled();
      await expect(receipt(page)).toHaveCount(0);
      await page.getByText("查看本次待核实的填写").click();
      await expect(page.getByText("训练次数 · 2", { exact: true })).toBeVisible();
    }
    expect(writes).toBe(1);
  } finally { await srv.close(); }
});

for (const trainings of [14, 15]) test(`已做段末，改第 1 周次数 · ${trainings} → ${trainings - 1} 练`, async ({ page }) => {
  const srv = await startLiveTestServer();
  try {
    const { path } = await seed(page, srv, [4, 4, 4, trainings - 12]);
    await open(page);
    await page.getByLabel("核对哪一周").selectOption(day(0));
    await expect(page.getByLabel("核对哪一周")).toHaveValue(day(0));
    await page.locator("#rv-tr").fill("3");
    await button(page, "预览更正").click();
    const changed = trainings === 14;
    await button(page, changed ? update : "确认更正并保存").click();
    await expect(receipt(page)).toContainText(changed ? "段末结论已更新" : "段末结论不变");
    await expect(receipt(page)).toContainText(day(0) + " 至 " + day(6));
    await expect(button(page, "查看可选的下一段")).toBeVisible();
    const read = await api(page, path + "/reviews/form", { startDate: day(0) });
    expect(read.endReceipt.state).toBe(changed ? "update" : "unchanged");
    expect(read.weeks).toHaveLength(4);
    expect(read.saved.record.trainings).toBe(3);
    expect(read.history[0].record.trainings).toBe(4);
    expect((await api(page, path + "/reviews/form", { startDate: day(21) })).endReceipt).toBeUndefined();
  } finally { await srv.close(); }
});

/** 仅在 startLiveTestServer 创建的每例临时库重现旧版已保存更正、未更新段末的中间状态。 */
function legacyCorrection(srv: Server, id: string, complete: boolean) {
  const db = openDatabase(join(dirname(srv.setupPath), "yangxia.sqlite"));
  try {
    db.exec("BEGIN IMMEDIATE");
    const at = day(28) + "T03:00:00.000Z";
    const saved = db.prepare("SELECT id,review_json FROM reviews WHERE profile_id=? AND start_date=?").get(id, day(21))!;
    const review = { ...JSON.parse(String(saved.review_json)), symptoms: true };
    if (complete) db.prepare(`INSERT INTO review_versions (review_id,profile_version,review_json,review_md,changed_at)
      SELECT r.id,p.version,r.review_json,r.review_md,? FROM reviews r JOIN profiles p ON r.profile_id=p.id WHERE r.id=?`)
      .run(at, saved.id);
    db.prepare("UPDATE reviews SET review_json=?,updated_at=? WHERE id=?").run(JSON.stringify(review), at, saved.id);
    const row = db.prepare("SELECT logical_path FROM assessments WHERE profile_id=? AND kind='段末'").get(id)!;
    const conflict = { kind: "late_session_conflict", reviewStart: day(21), detectedAt: at,
      issues: [{ path: row.logical_path + " conclusion", message: "结论和按规则重算的不一致" }] };
    db.prepare("UPDATE profiles SET version=version+1,has_conflict=1,conflict_json=? WHERE id=?").run(JSON.stringify(conflict), id);
    db.exec("COMMIT");
    return review;
  } finally { db.close(); }
}

for (const complete of [true, false]) test(`旧版已保存的更正 · ${complete ? "按原版本补核" : "缺原依据时只保存事实"}`, async ({ page }) => {
  const srv = await startLiveTestServer();
  try {
    const { id, path } = await seed(page, srv);
    const prior = legacyCorrection(srv, id, complete);
    await open(page, true);
    await expect(page.locator(".review-page")).toContainText("段末结论待核对");
    const requests: Record<string, unknown>[] = [];
    page.on("request", req => {
      if (req.url().endsWith(path + "/reviews")) requests.push(req.postDataJSON());
    });
    if (complete) {
      await button(page, "核对段末结论").click();
      await expect(button(page, "确认更新段末结论")).toBeEnabled();
      expect(requests).toHaveLength(1);
      await button(page, "确认更新段末结论").click();
      await expect(receipt(page)).toContainText("已核对原周复盘，段末结论已更新");
      expect(requests).toHaveLength(2);
      for (const req of requests) {
        expect(req.reviewJson).toEqual(prior);
        expect(req.reviewMd).toBe(originalMd);
        expect(req.next).toBeUndefined();
      }
      const read = await api(page, path + "/reviews/form", {});
      expect(read.endRepair).toBeUndefined();
      expect(read.history).toHaveLength(1);
      expect(read.endReceipt.state).toBe("update");
    } else {
      await expect(button(page, "核对段末结论")).toHaveCount(0);
      await expect(page.locator(".review-page")).toContainText("重复提交评估不能解决");
      await page.getByText(/看记录或补充实际次数/).click();
      await page.locator("#rv-tr").fill("3");
      await button(page, "预览更正").click();
      await expect(page.locator(".review-page")).not.toContainText(/npm run|\.json|\{"result"/);
      await button(page, "只保存更正，暂不开段").click();
      await expect(receipt(page)).toContainText("复盘已更正，段末结论待核对");
      await expect(button(page, "查看可选的下一段")).toHaveCount(0);
      await page.getByRole("tab", { name: "评估", exact: true }).click();
      await page.getByRole("tab", { name: "段末", exact: true }).click();
      await expect(page.locator(".end-assessment")).toContainText("重复提交评估不能解决");
      await expect(page.locator(".end-assessment")).toContainText("无法核实 " + day(21) + " 开始的原复盘版本");
      await page.getByText(/仅供查阅，不能用于开段 · 查看原件/).click();
      await expect(page.getByText("单车 · 稳态 · 20 分钟")).toBeVisible();
      await expect(button(page, "重新填写段末评估")).toHaveCount(0);
      await expect(button(page, "保存段末评估")).toHaveCount(0);
    }
  } finally { await srv.close(); }
});

async function openFutureWeek(page: Page, srv: Server, late: boolean, managed = false, published = false, standard = false) {
  const { id, path } = await seed(page, srv, undefined, 1, managed);
  const { version } = await api(page, path + "/next-segment");
  await api(page, path + "/next-segment", { optionId: standard ? "repeat-standard" : "enter-stable",
    ...(standard && { trainingChoice: true }), start: day(29), expectedVersion: version });
  if (published) await api(page, path + "/courses/publish", { week: 1, day: "A" });
  if (late) await api(page, "/api/mobile/day-events", { profileId: id, offline: true, event: {
    schema: DAY_FORMAT, id: "late-next", date: day(27), decision: "今天不练", symptoms: { pain: true, dizzy: false, chest: false },
  } });
  await page.reload();
  if (late) {
    await button(page, "去核对周复盘").click();
    await expect(page.locator(".cross-review")).toContainText("报告已收到");
    await expect(page.locator(".cross-review")).toContainText(day(27));
  } else {
    await page.getByRole("button", { name: /^评估与?复盘$/ }).click();
    await page.getByLabel("核对哪一周").selectOption(day(21));
    await expect(page.getByLabel("核对哪一周")).toHaveValue(day(21));
  }
  return path;
}

for (const mode of ["本人补记", "补传", "代管先单存再断网", "确认时跨日"]) test("跨段更正 · " + mode, async ({ page }) => {
  const srv = await startLiveTestServer();
  try {
    const separate = mode === "代管先单存再断网";
    const path = await openFutureWeek(page, srv, mode !== "本人补记", separate);
    const requests: Record<string, unknown>[] = [];
    await page.route("**" + path + "/reviews", async route => {
      const body = route.request().postDataJSON();
      requests.push(body);
      if (!separate || body.preview || !body.undoNextSegment) return route.continue();
      const response = await route.fetch();
      expect(response.status()).toBe(201);
      return route.abort();
    });
    if (mode === "本人补记") {
      await expect(page.locator(".cross-review")).toHaveCount(0);
      await page.getByRole("group", { name: "有没有疼痛、头晕、胸闷" }).getByRole("button", { name: "有", exact: true }).click();
      await expect(page.locator(".cross-review")).toContainText("本次填写");
    }
    if (separate) {
      await button(page, "先只更正复盘").click();
      await button(page, "只保存复盘更正").click();
      await expect(page.locator(".review-page")).toContainText("第 2 段未撤回");
      await button(page, "核对段末结论").click();
    } else await button(page, "预览更正").click();
    const cross = page.locator(".cross-review");
    const confirm = button(page, (separate ? "更新结论" : "保存更正") + "并撤回第 2 段");
    await expect(confirm).toBeEnabled();
    await expect(cross).toContainText("添装备 → 原样");
    await expect(cross).toContainText(day(29));
    await expect(cross).toContainText("120");
    expect(requests.filter(r => r.undoNextSegment)).toHaveLength(1);
    expect(requests.at(-1)).toMatchObject({ preview: true, undoNextSegment: true, startDate: day(21) });
    expect(requests.at(-1)?.next).toBeUndefined();
    if (mode === "确认时跨日") srv.setNow(new Date(day(28) + "T16:01Z"));
    await confirm.click();
    if (mode === "确认时跨日") {
      await expect(page.locator(".review-page")).toContainText("已到开始日期");
      await expect(confirm).toHaveCount(0);
      expect((await api(page,path + "/reviews/form",{startDate:day(21)})).weeks).toHaveLength(5);
      return;
    }
    if (separate) {
      await expect(page.locator(".review-page")).toContainText("已保存的复盘更正仍在");
      await expect(page.locator(".review-page")).not.toContainText("还不能确认复盘是否已保存");
      await button(page, "核对办理结果").click();
    }
    await expect(receipt(page)).toContainText(day(29) + " 开始的第 2 段已撤回");
    await expect(receipt(page)).toContainText("已回到第 1 段第 4 周");
    await expect(receipt(page)).toContainText("今天 → 刷新");
    await expect(receipt(page).getByRole("heading")).toBeInViewport();
    expect(requests.filter(r => !r.preview && r.undoNextSegment)).toHaveLength(1);
    expect(requests.filter(r => !r.preview && !r.undoNextSegment)).toHaveLength(separate ? 1 : 0);
    await button(page, "查看原周记录").click();
    await expect(page.getByLabel("核对哪一周")).toHaveValue(day(21));
    await expect(page.locator(".review-page")).toContainText("已回填第 2 版");
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  } finally { await srv.close(); }
});

test("跨段更正 · 单存后跨日再核对，可重读原周且不重复保存", async ({ page }) => {
  const srv = await startLiveTestServer();
  try {
    const path = await openFutureWeek(page, srv, true, true);
    let writes = 0;
    page.on("request", req => {
      if (req.url().endsWith(path + "/reviews") && !req.postDataJSON().preview) writes++;
    });
    await button(page, "先只更正复盘").click();
    await button(page, "只保存复盘更正").click();
    await expect(button(page, "核对段末结论")).toBeEnabled();
    srv.setNow(new Date(day(28) + "T16:01Z"));
    await button(page, "核对段末结论").click();
    const review = page.locator(".review-page");
    await expect(review).toContainText("已到开始日期");
    await expect(review).not.toContainText("尚未保存。请核对填写");
    await expect(review).toContainText("原周复盘已保存");
    await expect(button(page, "核对段末结论")).toBeDisabled();
    await button(page, "重新读取原周记录").click();
    await expect(page.locator(".cross-review")).toContainText("已到开始日期");
    await expect(button(page, "核对段末结论")).toHaveCount(0);
    const current = await api(page, path + "/reviews/form", { startDate: day(21) });
    expect(current.weeks).toHaveLength(5);
    expect(current.saved.record.symptoms).toBe(true);
    expect(current.history).toHaveLength(1);
    expect(writes).toBe(1);
  } finally { await srv.close(); }
});

test("跨段更正 · 不影响开段时仅预览复盘，不因预览或取消提交", async ({page}) => {
  const srv = await startLiveTestServer();
  try {
    const path = await openFutureWeek(page,srv,false);
    const requests: Record<string,unknown>[] = [];
    page.on("request",req => {
      if (req.url().endsWith(path + "/reviews")) requests.push(req.postDataJSON());
    });
    await page.locator(".review-page summary").filter({ hasText: "看记录或补充实际次数" }).click();
    await page.locator("#rv-tr").fill("3");
    await button(page,"预览更正").click();
    await expect(page.locator(".cross-review")).toContainText("本次更正不影响原开段选择");
    await expect(button(page,"保存更正并撤回第 2 段")).toHaveCount(0);
    await button(page,"返回原周").click();
    expect(requests.map(r=>[r.preview,r.undoNextSegment])).toEqual([[true,true],[true,undefined]]);
    await button(page,"预览更正").click();
    await button(page,"只保存复盘更正").click();
    await expect(page.locator(".review-page")).toContainText("第 2 段未撤回");
    const read = await api(page,path + "/reviews/form",{startDate:day(21)});
    expect(read.weeks).toHaveLength(5);
    expect(read.saved.record.trainings).toBe(3);
  } finally { await srv.close(); }
});

test("跨段更正 · 新段已发课，预览仅允许更正原周，不能撤回新段", async ({page}) => {
  const srv = await startLiveTestServer();
  try {
    const path = await openFutureWeek(page,srv,true,false,true);
    const cross = page.locator(".cross-review");
    await expect(cross).toContainText("发过课");
    await page.getByText("查看受影响记录 · 原周和后续安排").click();
    const affected = "第 2 段第 1 周（" + day(29) + " 起）";
    await expect(page.locator(".cross-history")).toContainText(affected);
    await expect(page.locator(".cross-history")).not.toContainText(/(?:segments|段)\[/);
    await button(page,"预览复盘更正").click();
    await expect(cross).toContainText(affected);
    await expect(cross).not.toContainText(/(?:segments|段)\[/);
    await expect(button(page,"保存更正并撤回第 2 段")).toHaveCount(0);
    await button(page,"只保存复盘更正").click();
    await expect(page.locator(".review-page")).toContainText("第 2 段未撤回");
    const read = await api(page, path + "/reviews/form", { startDate: day(21) });
    expect(read.weeks).toHaveLength(5);
    expect(read.saved.record.symptoms).toBe(true);
    expect(read.history).toHaveLength(1);
  } finally { await srv.close(); }
});

test("跨段更正 · 结论已变但标准段仍适用，只存真实更正，不重复引向联办", async ({page}) => {
  const srv = await startLiveTestServer();
  try {
    const path = await openFutureWeek(page,srv,true,false,false,true);
    const cross = page.locator(".cross-review");
    await button(page,"预览更正").click();
    await expect(cross).toContainText("只保存原周事实");
    await expect(cross).not.toContainText("本次更正不影响原开段选择");
    await expect(button(page,"保存更正并撤回第 2 段")).toHaveCount(0);
    await button(page,"只保存复盘更正").click();
    await expect(page.locator(".review-page")).toContainText("第 2 段未撤回");
    await expect(cross).toContainText("复盘已更正，段末结论未更新");
    await expect(button(page,"核对段末结论")).toHaveCount(0);
    await expect(button(page,"预览更正")).toHaveCount(0);
    const read = await api(page, path + "/reviews/form", { startDate: day(21) });
    expect(read.weeks).toHaveLength(5);
    expect(read.saved.record.symptoms).toBe(true);
    expect(read.history).toHaveLength(1);
  } finally { await srv.close(); }
});

test("跨段更正 · 不完整预览拒绝提交，写后结果不符只读回本次办理号", async ({page}) => {
  const srv = await startLiveTestServer();
  try {
    const path = await openFutureWeek(page,srv,true);
    let previews = 0, writes = 0;
    await page.route("**" + path + "/reviews", async route => {
      const response = await route.fetch();
      const json = await response.json();
      if (route.request().postDataJSON().preview) {
        if (++previews === 1) delete json.preview.withdrawal;
      } else {
        writes++;
        json.preview.withdrawal.start = day(30);
      }
      await route.fulfill({ response, json });
    });
    await button(page, "预览更正").click();
    await expect(page.locator(".review-page")).toContainText("无法核对更正预览");
    await expect(button(page,"保存更正并撤回第 2 段")).toHaveCount(0);
    expect(writes).toBe(0);
    await button(page,"预览更正").click();
    await button(page,"保存更正并撤回第 2 段").click();
    await expect(receipt(page)).toHaveCount(0);
    await button(page,"核对办理结果").click();
    await expect(receipt(page)).toContainText(day(29)+" 开始的第 2 段已撤回");
    expect(writes).toBe(1);
  } finally { await srv.close(); }
});

// 从冲突待办进入。要先测位置再点确认，避免浏览器自动滚动掩盖短屏上被导航栏挡住的问题。
for (const viewport of [{ width: 360, height: 580 }, { width: 416, height: 588 }]) {
  test(`跨段更正 · ${viewport.width}×${viewport.height} 预览聚焦后能读到安全提示并看到确认`, async ({ page }) => {
    const srv = await startLiveTestServer();
    try {
      const path = await openFutureWeek(page, srv, true);
      await page.setViewportSize(viewport);
      await page.reload();
      await button(page, "去核对周复盘").click();
      const card = page.locator(".cross-review");
      const confirm = button(page, "保存更正并撤回第 2 段");
      await button(page, "预览更正").click();
      await expect(confirm).toBeEnabled();
      await expect(card.getByRole("status")).toBeFocused();
      await expect(card).toContainText("120");
      await expect(card).toContainText("添装备 → 原样");
      await expect(card).toContainText(day(29));
      await expect.poll(() => confirm.evaluate(node => {
        const main = node.closest(".cross-review")!;
        const header = document.querySelector(".appbar")!.getBoundingClientRect();
        const nav = document.querySelector(".bottomnav")!.getBoundingClientRect();
        const first = main.querySelector('[role="status"]')!.getBoundingClientRect();
        const last = node.getBoundingClientRect();
        return first.top >= header.bottom && last.bottom <= nav.top && last.left >= 0 && last.right <= innerWidth &&
          document.documentElement.scrollWidth <= innerWidth && document.elementFromPoint(last.x + last.width / 2,
            last.y + last.height / 2) === node;
      })).toBe(true);
      await button(page, "返回原周").click();
      expect((await api(page, path + "/reviews/form", { startDate: day(21) })).weeks).toHaveLength(5);
    } finally { await srv.close(); }
  });
}
