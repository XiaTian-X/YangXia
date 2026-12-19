import { expect, test, type Page } from "@playwright/test";
import type { ScheduleCheckItem } from "../src/types.ts";
import { api } from "./api.ts";
import { startLiveTestServer } from "./server.ts";
import { createByApi } from "./wizard.ts";

const button = (page: Page, name: string) => page.getByRole("button", { name, exact: true });
const password = "AdminPass123!";
const start = "2026-11-02";
const back = (page: Page) => button(page, "返回排课重新检查");

async function setup(page: Page, srv: Awaited<ReturnType<typeof startLiveTestServer>>) {
  await page.goto(srv.baseUrl);
  for (const [name, value] of Object.entries({ password, confirmPassword: password, setupCode: srv.setupCode })) {
    await page.locator("input[name=" + name + "]").fill(value);
  }
  await button(page, "创建管理员并进入").click();
  await expect(button(page, "去建档")).toBeVisible();
  const answers = { stage: "18–39 岁", venue: "bw", product: "18-39岁-纯徒手版" };
  const { form } = await api(page, "/api/intake/form", answers);
  const screening = Object.fromEntries(form.screening.items.map((x: string) => [x, "否"]));
  const { id } = await createByApi(page, api, "/api/profiles/from-intake", {
    input: {
      code: "定位甲",
      timezone: "Asia/Shanghai",
      startDate: start,
      birth: "1999-03",
      body: "不记",
      answers: { ...answers, screening },
      choices: ["door-row"],
    },
  });
  return id as string;
}

test("排课直达缺题，核对保存后不再自动打开，返回时重新核对入门待办", async ({ page }) => {
  const srv = await startLiveTestServer();
  try {
    const id = await setup(page, srv);
    srv.beforeScreeningUpgrade(id);
    await page.reload();
    await button(page, "去补齐筛查").click();
    const focused = page.locator(".task-focus");
    await expect(focused).toContainText("需补答");
    await expect(focused).toBeFocused();
    await expect(focused.locator("input:checked")).toHaveCount(0);
    await focused.getByLabel("否").check();
    await page.getByLabel(/已在 .*逐项重新核对全部答案/).check();
    await button(page, "保存本次筛查").click();
    await expect(button(page, "重新筛查")).toBeVisible();
    await expect(button(page, "保存本次筛查")).toHaveCount(0);
    await back(page).click();
    await expect(page.getByText("完成入门评估后再排课")).toBeVisible();
    await expect(page.getByRole("region", { name: "按日期安排课程" })).toHaveCount(0);
    await expect(button(page, "暂停计划")).toHaveCount(0);
    await expect(page.getByRole("button", { name: /发布第 .* 日课程/ })).toHaveCount(0);
    await button(page, "去家庭与档案核对").click();
    await expect(focused).toContainText("还缺首次入门评估");
    await expect(focused).toBeFocused();
    await expect(button(page, "继续入门评估")).toBeVisible();
    expect(new URL(page.url()).search).toBe("");
  } finally {
    await srv.close();
  }
});

test("排课入口按需展开，定位实际周和触发选项，保护未保存修改，不自动勾选", async ({ page }) => {
  const srv = await startLiveTestServer();
  try {
    const id = await setup(page, srv);
    // 只替换排课提示。目标页各自读取实际表单，不能自动提交任何项目。
    let goal: Partial<ScheduleCheckItem> = { target: "review", start };
    await page.route("**/schedule/check", async (route) => {
      const { expectedVersion, templateHash, date } = route.request().postDataJSON();
      await route.fulfill({
        json: {
          profileId: id,
          version: expectedVersion,
          templateHash,
          date,
          plan: "blocked",
          publish: "blocked",
          items: [{ code: "EXAMPLE", role: "本人", level: "block", message: "请核对", affects: ["plan", "publish"], ...goal }],
        },
      });
    });
    await page.reload();
    const review = page.waitForRequest((r) => r.url().endsWith("/reviews/form"));
    await button(page, "去核对周复盘").click();
    expect((await review).postDataJSON().startDate).toBe(start);
    const focus = page.locator(".task-focus");
    await expect(focus).toBeFocused();
    await expect(focus.locator("select")).toHaveValue(start);

    goal = { target: "assess", kind: "触发", reason: "满一年" };
    await back(page).click();
    await button(page, "去评估").click();
    await expect(page.getByRole("tab", { name: "触发" })).toHaveAttribute("aria-selected", "true");
    await expect(focus).toHaveText("满一年");
    await expect(focus).toBeFocused();
    await expect(focus).toHaveAttribute("aria-pressed", "false");
    await focus.click();
    page.once("dialog", (dialog) => dialog.dismiss());
    await page.getByRole("navigation", { name: "主导航" }).getByRole("button", { name: "排课中心" }).click();
    await expect(focus).toHaveAttribute("aria-pressed", "true");
    page.once("dialog", (dialog) => dialog.dismiss());
    await back(page).click();
    await expect(focus).toHaveAttribute("aria-pressed", "true");
    goal = { target: "changePlan" };
    page.once("dialog", (dialog) => dialog.accept());
    await back(page).click();
    await button(page, "去换版").click();
    await expect(focus).toBeFocused();
    await expect(focus).toContainText("准备换到哪份起始期成品");
    await expect(focus.locator("select")).toHaveValue("");

    goal = { target: "clearance", code: "CARDIO_CLEAR" };
    await back(page).click();
    await button(page, "核对专项意见").click();
    await expect(focus).toContainText("要登记哪一项");
    await expect(focus).toBeFocused();
    await expect(focus.locator("select")).toHaveValue("");

    goal = { target: "choices" };
    await back(page).click();
    await button(page, "核对器材").click();
    await expect(focus).toHaveAttribute("aria-label", "能用的器材");
    await expect(focus).toBeFocused();

    goal = { target: "consent", kind: "风险告知", by: "本人" };
    await back(page).click();
    await button(page, "去核对告知").click();
    await expect(focus).toHaveAttribute("data-consent", "风险告知-本人-训练");
    await expect(focus).toBeFocused();
    await expect(page.getByRole("dialog")).toHaveCount(0);
    expect(new URL(page.url()).search).toBe("");
  } finally {
    await srv.close();
  }
});
