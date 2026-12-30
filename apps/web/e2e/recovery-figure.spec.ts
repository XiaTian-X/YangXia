import { test, expect, type Page } from "@playwright/test";
import { fileURLToPath } from "node:url";
import preact from "@preact/preset-vite";
import { build } from "vite";
import type { RecoveryFigureProps } from "../src/pages/recovery-figure.ts";

let code = "", css = "";
test.beforeAll(async () => {
  const bundle = await build({
    configFile: false, logLevel: "error", plugins: [preact()],
    build: {
      write: false, lib: {
        entry: fileURLToPath(new URL("./recovery-figure-harness.tsx", import.meta.url)),
        name: "FigureHarness", formats: ["iife"],
      },
    },
  });
  for (const out of Array.isArray(bundle) ? bundle : [bundle]) {
    if (!("output" in out)) continue;
    for (const part of out.output) {
      if (part.type === "chunk") code += part.code;
      else if (part.fileName.endsWith(".css")) css += part.source;
    }
  }
  expect(css).toContain(".recovery-figure");
});

test.beforeEach(async ({ page }) => {
  await page.context().setOffline(true);
  await page.setViewportSize({ width: 320, height: 660 });
  await page.setContent('<html lang="zh-CN"><body></body></html>');
  await page.addStyleTag({ content: css });
  await page.addScriptTag({ content: code });
});

function show(page: Page, props: RecoveryFigureProps) {
  return page.evaluate(p => {
    (window as unknown as { FigureHarness: { show(value: RecoveryFigureProps): void } }).FigureHarness.show(p);
  }, props);
}

test("狭屏离线切视角和侧别，拖动与失焦后不续播", async ({ page }) => {
  const name = "臀肌 · 仰卧 4 字";
  const frame = page.getByRole("slider");
  await show(page, { name, side: 1 });
  const svg = page.getByRole("img");
  await expect(svg).toHaveAccessibleName(name + " · 侧面、俯视（从上往下看）");
  await expect(svg.locator("polyline")).toHaveCount(12);
  await expect(frame).toHaveValue("0");
  await page.getByRole("button", { name: "俯视" }).click();
  await expect(svg).toHaveAttribute("viewBox", "211 30 203 186");
  await expect(page.locator("figure")).toContainText("右踝搭左膝");
  const play = page.getByRole("button", { name: "播放图示" });
  await play.click();
  await expect(frame).not.toHaveValue("0");
  await page.getByRole("button", { name: "暂停图示" }).click();
  await frame.press("Home");
  await expect(frame).toHaveValue("0");
  await frame.press("ArrowRight");
  await expect(frame).toHaveValue("1");
  await page.getByRole("button", { name: "回首帧" }).click();
  await play.click();
  await page.evaluate(() => window.dispatchEvent(new Event("blur")));
  await expect(play).toBeVisible();
  await play.click();
  await show(page, { name, side: 2 });
  await expect(play).toBeVisible();
  await expect(frame).toHaveValue("0");
  await expect(svg).toHaveAttribute("viewBox", "0 30 420 186");
  await expect(page.locator("figure")).toContainText("图仅示原例，以本侧文字为准");
  await expect(page.locator("figure")).toContainText("左踝搭右膝");
  await expect(page.locator("figure")).not.toContainText("右踝搭左膝");
  await show(page, { name: "胸椎旋转 · 穿针", side: 2 });
  await expect(page.locator("figure")).toContainText("左肩着地");
  await expect(page.locator("figure")).not.toContainText("右肩着地");
  await expect(page.locator("figure")).toContainText("图仅示原例");
  await play.click();
  await page.locator("summary").click();
  await expect(svg).toBeHidden();
  await page.locator("summary").click();
  await expect(play).toBeVisible();
  expect(await page.evaluate(() => document.body.scrollWidth)).toBeLessThanOrEqual(320);
});

test("收尾切图不沿用上一图的播放，替代、失效和错误输入撤下原图", async ({ page }) => {
  const name = "猫牛式和婴儿式";
  const svg = page.getByRole("img");
  await show(page, { name });
  await expect(svg).toHaveAccessibleName(/猫牛式 · 侧面/);
  await page.getByRole("button", { name: "播放图示" }).click();
  await page.getByRole("button", { name: "婴儿式" }).click();
  await expect(svg).toHaveAccessibleName(/婴儿式 · 侧面/);
  await expect(page.getByRole("slider")).toHaveValue("0");
  await expect(page.locator("figure")).toContainText("自行换项");
  await show(page, { name, alternative: true });
  await expect(svg).toHaveCount(0);
  await expect(page.getByText(/替代姿势暂无对应图/)).toBeVisible();
  await show(page, { name });
  await expect(svg).toHaveAccessibleName(/猫牛式 · 侧面/);
  await show(page, { name, enabled: false });
  await expect(page.locator("figure")).toHaveCount(0);
  await show(page, { name: "站姿穿针" });
  await expect(svg).toHaveCount(0);
  await expect(page.locator("audio, video, iframe, img, animate, svg script")).toHaveCount(0);
});
