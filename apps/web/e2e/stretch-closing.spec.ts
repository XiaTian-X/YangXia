import { test, expect } from "@playwright/test";
import { fileURLToPath } from "node:url";
import { readFileSync } from "node:fs";
import preact from "@preact/preset-vite";
import { build } from "vite";
import type { GuideSequence } from "@yangxia/course-core";

test("拉伸预览 · 整套缺图时普通、替代收尾仍可按当前项切换正文和呼吸", async ({ page }) => {
  const sequence: GuideSequence = JSON.parse(readFileSync(new URL("../../../contracts/fixtures/data/rules.json", import.meta.url), "utf8"))
    .readiness.byProduct["18-39岁-居家版"].stretches.rest;
  const bundle = await build({
    configFile: false, logLevel: "error", plugins: [preact()],
    build: { write: false, lib: { name: "ClosingTest", formats: ["iife"],
      entry: fileURLToPath(new URL("./stretch-closing-harness.tsx", import.meta.url)) } },
  });
  await page.context().setOffline(true);
  await page.setViewportSize({ width: 375, height: 740 });
  await page.setContent('<html lang="zh-CN"><body></body></html>');
  for (const out of Array.isArray(bundle) ? bundle : [bundle]) {
    if ("output" in out) for (const part of out.output) {
      if (part.type === "chunk") await page.addScriptTag({ content: part.code });
    }
  }
  await page.evaluate(s => (window as unknown as { ClosingTest: { show(s: GuideSequence): void } }).ClosingTest.show(s), sequence);
  const closing = page.locator(".stretch-chapter").last();
  await closing.locator("summary").click();
  for (const [name, text, breath] of [
    ["猫牛式", "四足跪姿", "吸气塌腰抬头"],
    ["婴儿式", "跪坐，上身趴下", "拉进去时呼气"],
    ["站姿猫牛式", "双手扶长凳或桌沿", "吸气塌腰抬头"],
    ["背阔肌拉伸", "双手抓住齐腰高的固定物", "拉进去时呼气"],
  ]) {
    if (name === "站姿猫牛式") await page.getByRole("button", { name: "查看原文的替代做法" }).click();
    await closing.getByRole("button", { name, exact: true }).click();
    await expect(closing.locator("strong")).toHaveText(name);
    await expect(closing).toContainText(name + "暂无对应图");
    await expect(closing).toContainText(text);
    await expect(closing).toContainText(breath);
    await expect(closing).toContainText("4 分钟，自行换项");
    await expect(closing).not.toContainText(/30 秒|照上一项/);
    await expect(closing.locator("figure")).toHaveCount(0);
  }
});
