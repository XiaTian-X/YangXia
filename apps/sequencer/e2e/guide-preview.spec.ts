import { expect, test, type Page } from "@playwright/test";
import { readFileSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { packCourse } from "../../../packages/course-core/src/package.ts";
import { previewCourses } from "../test/fixtures/preview-course.ts";
import { APP, loadCourse, openMore } from "./ui.ts";

const plain = readFileSync(new URL(APP), "utf8");
const pack = (course: unknown) => {
  const result = packCourse(plain, course, "2026-11-24");
  if (!result.html) throw new Error(result.error);
  return result.html;
};
async function expectBothViews(page: Page) {
  const heads = page.locator('dialog.guide-preview circle[fill="#ffffff"]');
  await expect(heads).toHaveCount(2);
  for (const i of [0, 1]) {
    const head = heads.nth(i);
    await expect(head).toHaveCSS("stroke-width", "5px");
    const x = Number(await head.getAttribute("cx"));
    expect(x).toBeGreaterThan(i * 420);
    expect(x).toBeLessThan((i + 1) * 420);
  }
}

const importHtml = (page: Page, html: string) => page.setInputFiles("input[data-input=course]", {
  name: "合成课程.html", mimeType: "text/html", buffer: Buffer.from(html),
});

test("离线包练前只看实收死虫式，换角度与失焦停止、收起重置，编辑后撤图", async ({ page }, testInfo) => {
  const parts = previewCourses("A", { training: true });
  const file = testInfo.outputPath("第二部分.html");
  writeFileSync(file, pack(parts[1]));
  await page.setViewportSize({ width: 320, height: 640 });
  await page.goto(pathToFileURL(file).href);
  const move = page.locator("[data-move]").filter({ hasText: "死虫式" });
  await move.locator("summary").click();
  const button = page.locator("[data-guide=dead-bug]");
  await button.click();
  const dialog = page.getByRole("dialog", { name: "死虫式示意" });
  const frame = dialog.getByRole("img");
  const play = dialog.getByRole("button", { name: "播放图示" });
  await expect(frame).toHaveAttribute("data-frame", "0");
  await expectBothViews(page);
  expect(await dialog.evaluate(d => d.scrollWidth <= d.clientWidth)).toBe(true);
  await play.click();
  await expect(frame).not.toHaveAttribute("data-frame", "0");
  await dialog.getByRole("button", { name: "俯视" }).click();
  await expect(play).toBeVisible();
  await expect(frame).toHaveAttribute("viewBox", "420 32 420 234");
  await play.click();
  await expect(dialog.getByRole("button", { name: "暂停图示" })).toBeVisible();
  await page.evaluate(() => window.dispatchEvent(new Event("blur")));
  await expect(play).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  await button.click();
  await expect(frame).toHaveAttribute("data-frame", "0");
  await dialog.getByRole("button", { name: "关闭" }).click();
  await openMore(page, "editor");
  await page.locator('[data-more=editor] input[type="text"]').first().fill("改了动作名");
  await page.locator("[data-nav=today]").click();
  await expect(page.getByText(/已手动修改/)).toBeVisible();
  await expect(page.locator("[data-guide]")).toHaveCount(0);
  await importHtml(page, pack(parts[0]));
  await expect(page.locator("[data-course-details]")).toContainText("第 1 部分");
  await expect(page.locator("[data-guide]")).toHaveCount(0);
});

test("导入本版包可分看 Y、T、W，拖动停图，到末帧不循环，旧包和独立 JSON 保留原文", async ({ page }) => {
  await page.goto(APP);
  const [course] = previewCourses("C");
  const html = pack(course);
  await importHtml(page, html);
  await page.locator("[data-guide=ytw]").click();
  const dialog = page.getByRole("dialog", { name: "俯卧 YTW示意" });
  const frame = dialog.getByRole("img");
  const play = dialog.getByRole("button", { name: "播放图示" });
  for (const [letter, n] of [["Y", "14"], ["T", "44"], ["W", "74"]]) {
    await dialog.getByRole("button", { name: letter, exact: true }).click();
    await expect(frame).toHaveAttribute("data-frame", n);
    await expectBothViews(page);
  }
  await play.click();
  await dialog.getByRole("slider").fill("89");
  await expect(play).toBeVisible();
  await expect(frame).toHaveAttribute("data-frame", "89");
  await play.click();
  await expect(frame).toHaveAttribute("data-frame", "90");
  await expect(play).toBeVisible();
  await dialog.getByRole("button", { name: "关闭" }).click();
  await importHtml(page, html.replace(/source=[a-f0-9]{64}/, "source=none"));
  await expect(page.locator("[data-guide]")).toHaveCount(0);
  await expect(page.locator("[data-follow]")).toContainText("俯卧 YTW");
  await expect(page.locator("[data-start]")).toBeEnabled();
  await loadCourse(page, course);
  await expect(page.locator("[data-packaged]")).toHaveCount(0);
  await expect(page.locator("[data-follow]")).toContainText("本项没有匹配的示意图");
  await expect(page.locator("[data-guide]")).toHaveCount(0);
});

test("肩点示意只在标准位的练前卡，跪姿不借图", async ({ page }) => {
  await page.goto(APP);
  await importHtml(page, pack(previewCourses("B")[0]));
  await page.locator('[data-guide="shoulder-tap"]').click();
  const dialog = page.getByRole("dialog", { name: "平板肩点·标准示意" });
  await expect(dialog.getByText(/仅标准宽脚位/)).toBeVisible();
  await expectBothViews(page);
  await dialog.getByRole("button", { name: "关闭" }).click();
  await expect(page.getByText(/本次已做/)).toHaveCount(0);
  await importHtml(page, pack(previewCourses("B", { level: 1 })[0]));
  await expect(page.getByText(/平板肩点·跪姿/)).toBeVisible();
  await expect(page.locator("[data-guide]")).toHaveCount(0);
});
