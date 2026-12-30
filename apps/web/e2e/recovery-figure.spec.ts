import { test, expect, type Page } from "@playwright/test";
import { fileURLToPath } from "node:url";
import preact from "@preact/preset-vite";
import { build } from "vite";
import type { GuideFigureProps, RecoveryFigureProps } from "../src/pages/recovery-figure.ts";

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

type GuideInput = Omit<GuideFigureProps, "beforePlay">;

function showGuide(page: Page, props: GuideInput, allow = true) {
  return page.evaluate(([p, ok]) => {
    (window as unknown as { FigureHarness: { guide(value: GuideInput, allow: boolean): void } }).FigureHarness.guide(p, ok);
  }, [props, allow] as const);
}

test("计时只保留已核双视角静帧，旧帧和失效控件撤下", async ({ page }) => {
  const props = { scope: "rest", name: "背阔肌" };
  const svg = page.getByRole("img");
  await showGuide(page, props);
  await page.getByRole("slider").press("End");
  await expect(svg).toHaveAttribute("data-frame", "72");
  await showGuide(page, { ...props, still: true });
  await expect(svg).toHaveAttribute("data-frame", "0");
  await expect(page.getByRole("button")).toHaveCount(0);
  await expect(page.getByRole("slider")).toHaveCount(0);
  await expect(svg.locator("polyline").first()).toHaveCSS("stroke-width", "4.3px");
  await expect(svg.locator("circle[stroke]:not([stroke=none])").first()).toHaveCSS("fill", "rgb(255, 255, 255)");
  await showGuide(page, { scope: "rest", name: "猫牛式和婴儿式", still: true });
  await expect(svg).toHaveCount(0);
  await showGuide(page, { ...props, enabled: false });
  await expect(page.locator("figure")).toHaveCount(0);
  for (const name of ["臀肌 · 仰卧 4 字", "胸椎旋转 · 穿针"]) {
    await showGuide(page, { scope: "rest", name, side: 1 });
    await page.getByRole("button", { name: "看示范" }).click();
    await showGuide(page, { scope: "rest", name, side: 2 });
    await expect(svg).toHaveCount(0);
    await expect(page.getByRole("slider")).toHaveCount(0);
  }
});

test("播放互斥失败不启动，阅读令牌变化、失焦和切收尾都停播", async ({ page }) => {
  const props = { scope: "rest", name: "猫牛式和婴儿式", stopKey: 0 };
  const play = page.getByRole("button", { name: "看示范" });
  const child = page.getByRole("button", { name: "婴儿式" });
  const slider = page.getByRole("slider");
  await showGuide(page, props, false);
  await play.click();
  await child.click();
  await expect(page.getByRole("img")).toHaveAccessibleName(/猫牛式/);
  await expect(play).toBeVisible();
  await showGuide(page, props);
  await play.click();
  await expect(slider).not.toHaveValue("0");
  await showGuide(page, { ...props, stopKey: 1 });
  await expect(play).toBeVisible();
  await play.click();
  await child.click();
  await expect(page.getByRole("img")).toHaveAccessibleName(/婴儿式/);
  await expect(play).toBeVisible();
  await expect(slider).toHaveValue("0");
  await play.click();
  await page.evaluate(() => window.dispatchEvent(new Event("blur")));
  await expect(play).toBeVisible();
  await showGuide(page, { scope: "standing", name: "站姿猫牛式" });
  await expect(page.getByRole("img")).toHaveAccessibleName("站姿猫牛式 · 侧面、斜前方");
  await showGuide(page, { scope: "standing", name: "站姿穿针" });
  await expect(page.locator("figure")).toHaveCount(0);
});

test("手腕两种做法仅切说明，三项预览各自取正确演示区，字母定位不续播", async ({ page }) => {
  const svg = page.getByRole("img");
  await showGuide(page, { scope: "cooldown", name: "手腕" });
  await expect(svg.locator("polygon")).toHaveAttribute("points", /^362 /);
  await page.getByRole("button", { name: "适应了：指尖朝向膝盖" }).click();
  await expect(svg.locator("polygon")).toHaveAttribute("points", /^274 /);
  await expect(page.getByRole("slider")).toHaveValue("0");
  for (const name of ["dead-bug", "shoulder-tap", "ytw"]) {
    await showGuide(page, { scope: "preview", name });
    await expect(svg).toHaveAttribute("viewBox", "0 32 840 234");
    await expect(svg.locator("polyline")).toHaveCount(12);
    await page.getByRole("button", { name: "俯视" }).click();
    await expect(svg).toHaveAttribute("viewBox", "420 32 420 234");
    await expect(svg.locator("circle[stroke]:not([stroke=none])")).toHaveCount(2);
    expect(await page.evaluate(() => document.body.scrollWidth)).toBeLessThanOrEqual(320);
  }
  for (const [n, letter] of ["Y", "T", "W"].entries()) {
    await page.getByRole("button", { name: "看示范" }).click();
    await page.getByRole("button", { name: "看 " + letter }).click();
    await expect(svg).toHaveAttribute("data-frame", String(14 + 30 * n));
    await expect(page.getByRole("button", { name: "看示范" })).toBeVisible();
  }
});

test("同屏开始、拖动、定位字母或切子图会停前图，停读失败不抢占", async ({ page }) => {
  await page.setViewportSize({ width: 1120, height: 1580 });
  async function chapter(allow: boolean) {
    await page.evaluate(ok => {
      (window as unknown as { FigureHarness: { chapter(allow: boolean): void } }).FigureHarness.chapter(ok);
    }, allow);
  }
  await chapter(false);
  const first = page.getByRole("figure").nth(0);
  const second = page.getByRole("figure").nth(1);
  const play = (card: typeof first) => card.getByRole("button", { name: "看示范" });
  const pause = page.getByRole("button", { name: "暂停图示" });
  await play(first).click();
  await play(second).click();
  await expect(first.getByRole("button", { name: "暂停图示" })).toBeVisible();
  await chapter(true);
  await play(second).click();
  await expect(pause).toHaveCount(1, { timeout: 1500 });
  await expect(play(first)).toBeVisible();
  await first.getByRole("slider").press("ArrowRight");
  await expect(pause).toHaveCount(0);
  await play(first).click();
  await page.getByRole("button", { name: "看 T" }).click();
  await expect(pause).toHaveCount(0);
  await play(second).click();
  await page.getByRole("button", { name: "婴儿式" }).click();
  await expect(pause).toHaveCount(0);
  await play(first).click();
  await showGuide(page, { scope: "rest", name: "婴儿式" });
  await expect(pause).toHaveCount(0);
  await expect(page.getByRole("slider")).toHaveValue("0");
});

test("宿主切换收尾时只保留对应单图，撤掉上一幅播放和内部切图按钮", async ({ page }) => {
  const closing = { scope: "rest", name: "猫牛式和婴儿式" };
  const art = page.getByRole("img");
  const internal = page.getByRole("group", { name: "只切换收尾示意图" });
  const play = page.getByRole("button", { name: "看示范" });
  await showGuide(page, { ...closing, closingPanel: 0 });
  await expect(art).toHaveAccessibleName(/^猫牛式 ·/);
  await expect(internal).toHaveCount(0);
  await page.getByRole("button", { name: "侧面" }).click();
  await play.click();
  await expect(page.getByRole("slider")).not.toHaveValue("0");
  await showGuide(page, { ...closing, closingPanel: 1 });
  await expect(art).toHaveCount(1);
  await expect(art).toHaveAccessibleName(/^婴儿式 · 侧面、斜前方$/);
  await expect(art).toHaveAttribute("data-frame", "0");
  await expect(internal).toHaveCount(0);
  await expect(page.getByText(/图示为往复示例/)).toHaveCount(0);
  await expect(play).toBeVisible();
  await play.click();
  await showGuide(page, { ...closing, closingPanel: 0 });
  await expect(art).toHaveAccessibleName(/^猫牛式 ·/);
  await expect(internal).toHaveCount(0);
  await expect(play).toBeVisible();
  await expect(page.getByRole("slider")).toHaveValue("0");
  await showGuide(page, { ...closing, closingPanel: 1, still: true });
  await expect(page.locator("figure")).toHaveCount(0);
  await showGuide(page, { ...closing, closingPanel: 2 as 0 | 1 });
  await expect(page.locator("figure")).toHaveCount(0);
  await showGuide(page, closing);
  await expect(internal).toBeVisible();
  await internal.getByRole("button", { name: "婴儿式" }).click();
  await expect(art).toHaveAccessibleName(/^婴儿式 ·/);
  await showGuide(page, { scope: "cooldown", name: "手腕", closingPanel: 1 });
  await expect(page.getByRole("group", { name: "查看手腕姿势" })).toBeVisible();
  await expect(art).toHaveAccessibleName(/^先让指尖朝前 ·/);
  await showGuide(page, { scope: "standing", name: "站姿穿针", closingPanel: 1 });
  await expect(page.locator("figure")).toHaveCount(0);
});
