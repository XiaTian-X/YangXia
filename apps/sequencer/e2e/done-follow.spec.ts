import { expect, test } from "@playwright/test";
import sample from "../../../contracts/fixtures/courses/ok-a18-home-w1-a.json" with { type: "json" };
import { APP, loadCourse, startLive, endLive, openSettings } from "./ui.ts";

test("练后可就地核对原课另做顺序和用量，保留已有输入及修改提醒", async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 760 });
  await page.goto(APP);
  await loadCourse(page, { ...sample, source: { ...sample.source, offlineId: "2".repeat(32) }, edited: true, offlineFollow: [
    { at: 0, name: "项目甲", reason: "播放前 · 本次用量甲" },
    { at: 1, name: "项目乙", reason: "中途暂停 · 本次用量乙" },
    { at: 4, name: "项目丙", reason: "结束后 · 本次用量丙" },
  ] }, sample.name);
  await startLive(page);
  await endLive(page);
  const form = page.locator("[data-done]");
  await form.locator("textarea").fill("合成输入");
  await form.locator('[data-symptom="dizzy"]').click();
  await openSettings(page);
  await page.locator('[data-nav="today"]').click();
  const card = form.locator("[data-follow]");
  await expect(card.locator("summary")).toContainText("原安排，仅供核对");
  await expect(card).not.toHaveAttribute("open", "");
  await card.locator("summary").click();
  await expect(card).toContainText("请先对照原课");
  expect(await card.innerText()).toMatch(/项目甲.*本次用量甲[\s\S]*项目乙.*本次用量乙[\s\S]*项目丙.*本次用量丙/);
  await expect(form.getByText(/已做过的不用重复/)).toBeVisible();
  await expect(form.locator("textarea")).toHaveValue("合成输入");
  await expect(form.locator('[data-symptom="dizzy"]')).toHaveAttribute("aria-pressed", "true");
  await expect(form.locator("[data-save-record]")).toBeEnabled();
});
