// 隔离服务端和合成档案。分别验证实际情况变化、旧情况补录和主动报告。
import { ASSESS_FORMAT } from "@yangxia/course-core";
import { expect, test, type Page } from "@playwright/test";
import { api } from "./api.ts";
import { startLiveTestServer } from "./server.ts";
import { createByApi } from "./wizard.ts";

const day = "2026-11-02";
const button = (page: Page, name: string) => page.getByRole("button", { name, exact: true });
const change = (page: Page) => page.getByRole("group", { name: "上次筛查后身体情况有变化吗" });
const pressure = (page: Page) => page.getByRole("group", { name: /有没有高血压/ });
const save = (page: Page) => button(page, "保存设置");
async function init(page: Page, srv: Awaited<ReturnType<typeof startLiveTestServer>>) {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(srv.baseUrl);
  const password = "AdminPass123!";
  for (const [name, value] of Object.entries({ password, confirmPassword: password, setupCode: srv.setupCode })) {
    await page.locator("input[name=" + name + "]").fill(value);
  }
  await button(page, "创建管理员并进入").click();
  await expect(button(page, "去建档")).toBeVisible();
}

async function profile(page: Page, senior = false) {
  const answers = senior
    ? { stage: "65 岁以上", product: "65岁以上-椅子辅助版" }
    : { stage: "18–39 岁", venue: "home", product: "18-39岁-居家版" };
  const { form } = await api(page, "/api/intake/form", answers);
  const screening = Object.fromEntries(form.screening.items.map((q: string) => [q, "否"]));
  const { id } = await createByApi(page, api, "/api/profiles/from-intake", {
    isManaged: senior,
    input: {
      timezone: "Asia/Shanghai", wake: "07:00", startDate: day,
      ...(senior
        ? { code: "长者乙", birth: "1950-05", walkBase: 20, doctorCleared: true, doctorDate: day }
        : { code: "核对甲", birth: "1995-05", body: "不记", choices: ["table-row"] }),
      answers: { ...answers, screening, ...(!senior && { conditions: { 高血压: false } }) },
    },
    initialAssessment: senior ? undefined : {
      schema: ASSESS_FORMAT, date: day, kind: "入门", base: 0, tests: [{ id: "pushup-test", level: 2, value: 8 }],
    },
  });
  return { id: id as string, path: "/api/profiles/" + id, count: form.screening.items.length as number };
}

test("身体情况变化先作废已发布课程，清空旧答案，不夹带同意，不丢作息草稿", async ({ page }) => {
  const srv = await startLiveTestServer();
  try {
    await init(page, srv);
    const { path, count } = await profile(page);
    await api(page, path + "/courses/publish", { week: 1, day: "A" });
    expect((await api(page, path + "/schedule")).activeCourses.length).toBeGreaterThan(0);
    await page.reload();
    await button(page, "家庭与档案").click();
    await page.locator("#ed-wake").fill("06:40");
    await button(page, "同意了").click();
    await page.locator("#ed-dd").fill(day);
    const yes = pressure(page).getByRole("button", { name: "是", exact: true });
    await yes.click();
    await expect(save(page)).toBeDisabled();
    await expect(change(page).locator('[aria-pressed="true"]')).toHaveCount(0);
    await expect(button(page, "同意了")).toHaveCount(0);
    await change(page).getByRole("button", { name: /仅补录/ }).click();
    await pressure(page).getByRole("button", { name: "没确认" }).click();
    await expect(change(page)).toHaveCount(0);
    await yes.click();
    await expect(change(page).locator('[aria-pressed="true"]')).toHaveCount(0);
    await change(page).getByRole("button", { name: /有变化/ }).click();
    await expect(page.getByText(/本次只保存训练条件/)).toBeVisible();
    const request = page.waitForRequest(r => r.method() === "PATCH" && r.url().endsWith(path));
    await button(page, "保存并重新筛查").click();
    const body = (await request).postDataJSON();
    expect(body.conditionChange).toBe("changed");
    expect(Object.keys(body.patch)).toEqual(["conditions"]);
    expect(body.patch.conditions.高血压).toBe(true);
    expect(body.patch.conditions.有氧问过医生).toBeUndefined();
    await expect(page.locator(".screen-item")).toHaveCount(count);
    await expect(page.locator(".screen-item input:checked")).toHaveCount(0);
    await expect(button(page, "保存本次筛查")).toBeDisabled();
    await expect(button(page, "同意了")).toHaveCount(0);
    await expect(page.locator("#ed-wake")).toHaveValue("06:40");
    const p = (await api(page, path)).profile;
    expect(p.screening).toMatchObject({ recheckPending: true, doctorCleared: false });
    expect(p.wake).toBe("07:00");
    expect((await api(page, path + "/schedule")).activeCourses).toHaveLength(0);
    for (let i = 0; i < count; i++) {
      await page.locator(".screen-item").nth(i).getByLabel(i === 0 ? "是" : "否", { exact: true }).check();
    }
    await page.getByLabel(/逐项重新核对全部答案/).check();
    await button(page, "保存本次筛查").click();
    await expect(button(page, "重新筛查")).toBeVisible();
    await expect(button(page, "同意了")).toHaveAttribute("aria-pressed", "false");
    await expect(page.locator("#ed-wake")).toHaveValue("06:40");
    const sc = (await api(page, path)).profile.screening;
    expect(sc.recheckPending).not.toBe(true);
    expect(sc.answers[0].answer).toBe("是");
    expect(sc.doctorCleared).toBe(false);
  } finally {
    await srv.close();
  }
});

test("切档后不沿用补录选择，长者主动报告立即暂停，补录不代答筛查", async ({ page }) => {
  const srv = await startLiveTestServer();
  try {
    await init(page, srv);
    const a = await profile(page);
    const b = await profile(page, true);
    await page.reload();
    const select = page.getByLabel("切换当前档案");
    await select.selectOption(a.id);
    await button(page, "家庭与档案").click();
    const yes = pressure(page).getByRole("button", { name: "是", exact: true });
    await yes.click();
    await change(page).getByRole("button", { name: /仅补录/ }).click();
    await select.selectOption(b.id);
    await expect(page.getByText(/视力、听力明显变差/)).toBeVisible();
    await button(page, "有变化或拿不准").click();
    await expect(page.locator(".screen-item")).toHaveCount(b.count);
    await expect(page.locator(".screen-item input:checked")).toHaveCount(0);
    await expect(button(page, "同意了")).toHaveCount(0);
    expect((await api(page, b.path)).profile.screening).toMatchObject({ recheckPending: true, doctorCleared: false });
    await select.selectOption(a.id);
    await yes.click();
    await expect(change(page).locator('[aria-pressed="true"]')).toHaveCount(0);
    await expect(save(page)).toBeDisabled();
    const before = (await api(page, a.path)).profile.screening;
    await change(page).getByRole("button", { name: /仅补录/ }).click();
    const request = page.waitForRequest(r => r.method() === "PATCH" && r.url().endsWith(a.path));
    await save(page).click();
    expect((await request).postDataJSON().conditionChange).toBe("correction");
    await expect(page.getByText(/已保存更正/)).toBeVisible();
    const after = (await api(page, a.path)).profile;
    expect(after.conditions.高血压).toBe(true);
    expect(after.screening).toEqual(before);
    await select.selectOption(b.id);
    await expect(page.getByText(/已保存更正/)).toHaveCount(0);
    expect((await api(page, b.path)).profile.screening.recheckPending).toBe(true);
  } finally {
    await srv.close();
  }
});

test("报告变化后响应丢失，先重读核对，不重复写入或沿用旧同意", async ({ page }) => {
  const srv = await startLiveTestServer();
  try {
    await init(page, srv);
    const { path, count } = await profile(page);
    await page.reload();
    await button(page, "家庭与档案").click();
    await pressure(page).getByRole("button", { name: "是", exact: true }).click();
    await change(page).getByRole("button", { name: /有变化/ }).click();
    let writes = 0;
    await page.route("**" + path, async route => {
      if (route.request().method() !== "PATCH") return route.continue();
      writes++;
      expect((await route.fetch()).ok()).toBe(true);
      await route.abort();
    });
    await button(page, "保存并重新筛查").click();
    await expect(page.getByText(/尚未确认变化是否已保存/)).toBeVisible();
    await expect(button(page, "保存并重新筛查")).toBeDisabled();
    await button(page, "重新读取档案并核对").click();
    await expect(button(page, "同意了")).toHaveCount(0);
    await button(page, "打开筛查").click();
    await expect(page.locator(".screen-item")).toHaveCount(count);
    await expect(page.locator(".screen-item input:checked")).toHaveCount(0);
    expect(writes).toBe(1);
    srv.setNow(new Date("2026-11-09T02:00:00Z"));
    await page.reload();
    await button(page, "评估与复盘").click();
    await expect(page.getByText(/请重新回答全部安全筛查题/)).toBeVisible();
    await expect(page.locator(".next-opts button")).toHaveCount(1);
    await expect(page.locator(".next-opts button")).toContainText("暂不安排下一周");
  } finally {
    await srv.close();
  }
});

test("报告变化后立即单独停记，不带入设置草稿，旧筛查表不能解除暂停", async ({ page }) => {
  const srv = await startLiveTestServer();
  try {
    await init(page, srv);
    const { path } = await profile(page);
    srv.setNow(new Date("2026-11-03T02:00:00Z"));
    const { version } = await api(page, path);
    await api(page, path, { expectedVersion: version, patch: { body: "记" } }, "PATCH");
    await page.reload();
    await button(page, "家庭与档案").click();
    await page.locator("#ed-wake").fill("06:40");
    await button(page, "有变化或拿不准").click();
    await expect(page.locator(".screen-item").first()).toBeVisible();
    await page.getByRole("group", { name: "体重、腰围记不记" }).getByRole("button", { name: "停记" }).click();
    const request = page.waitForRequest(r => r.method() === "PATCH" && r.url().endsWith(path));
    await button(page, "仅保存停记决定").click();
    expect((await request).postDataJSON().patch).toEqual({ body: "停记" });
    await expect(page.getByText(/已停止记录体重和腰围/)).toBeVisible();
    const current = (await api(page, path)).profile;
    expect(current).toMatchObject({ body: "停记", wake: "07:00", screening: { recheckPending: true, doctorCleared: false } });
    await expect(page.locator(".screen-item input:checked")).toHaveCount(0);
  } finally {
    await srv.close();
  }
});
