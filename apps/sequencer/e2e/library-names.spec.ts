import { expect, test, type Page } from "@playwright/test";
import { playbackText, type Course } from "@yangxia/course-core";
import { readFileSync } from "node:fs";
import { APP, loadCourse, openMore, openSettings } from "./ui.ts";

const key = "yangxia.sequencer.schemes";
const sample: Course = JSON.parse(readFileSync(new URL("../../../contracts/fixtures/courses/ok-a18-home-w1-a.json", import.meta.url), "utf8"));
const part = (n: number, batch: string): Course => ({
  ...sample,
  source: { ...sample.source, plan: "yangxia.plans/1", templates: "v2026.12.13", phase: "起始", type: "标准",
    segment: 1, offlineId: batch.repeat(32) },
  coaching: { part: { n, of: 2 } },
  blocks: [{ kind: "sets", items: sample.blocks[0].items.slice(2 * n - 2, 2 * n) }],
});
const original = part(1, "a");
const legacy = (course: Course) => ({
  name: course.name, savedAt: "2026-01-10T02:00:00.000Z", course, settings: { breath: "off", voiceBake: false },
});
const seed = (page: Page, raw: string) => page.evaluate(([k, value]) => localStorage.setItem(k, value), [key, raw]);
const stored = (page: Page) => page.evaluate(k => localStorage.getItem(k), key);
const save = (page: Page) => page.getByRole("button", { name: "保存到本机" }).click();

async function reloadScheme(page: Page, index: number, expected: Course) {
  await page.locator(".scheme").nth(index).getByRole("button", { name: "载入" }).click();
  await expect(page.locator('[data-nav="today"]')).toHaveAttribute("aria-current", "page");
  await openMore(page, "library");
  const [file] = await Promise.all([
    page.waitForEvent("download"),
    page.getByRole("button", { name: "导出课程 JSON" }).click(),
  ]);
  const loaded: Course = JSON.parse(readFileSync((await file.path())!, "utf8"));
  expect(playbackText(loaded)).toBe(playbackText(expected));
  expect(loaded.edited).toBe(expected.edited);
  return loaded.presentation?.sequencer;
}

test("同名、同编号的旧分课和新批次分别保存，按行载入原课和原设置", async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 720 });
  await page.goto(APP);
  const second = part(2, "b"), again = part(1, "c");
  const prior = [legacy(second), legacy(original)];
  const raw = JSON.stringify(prior);
  await seed(page, raw);
  await loadCourse(page, again, "腿臀训练");
  await openMore(page, "library");
  const rows = page.locator(".scheme");
  await expect(rows.locator("strong")).toHaveText(["腿臀训练", "腿臀训练"]);
  await expect(rows.first()).toContainText("第 2 部分，共 2 部分");
  await expect(rows.last()).toContainText("第 1 部分，共 2 部分");
  expect(await stored(page)).toBe(raw);
  await save(page);
  await expect(rows).toHaveCount(3);
  await expect(rows.first()).toContainText("第 1 部分，共 2 部分");
  await expect(rows.first()).not.toContainText(again.source.offlineId!);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(320);
  const saved = JSON.parse((await stored(page))!);
  expect(saved.slice(1)).toEqual(prior);
  expect(saved[0].name).toBe(sample.name);
  expect(saved[0].course).toEqual(again);
  await page.reload();
  await openMore(page, "library");
  expect(await reloadScheme(page, 0, again)).toMatchObject({ voiceBake: true });
  expect(await reloadScheme(page, 1, second)).toMatchObject({ voiceBake: false, breathLead: 0 });
  await rows.nth(1).getByRole("button", { name: "删除" }).click();
  await expect(rows).toHaveCount(2);
  expect(JSON.parse((await stored(page))!)).toEqual([saved[0], prior[1]]);
  await reloadScheme(page, 1, original);
});

test("同一分钟保存的同名课，按原成品、段次和周次找到原课，不展示凭据", async ({ page }) => {
  await page.goto(APP);
  const later = part(1, "b"), other = part(1, "c");
  later.source.week = 2;
  other.source.product = "18-39岁-纯徒手版";
  delete other.source.segment;
  const raw = JSON.stringify([original, later, other].map(legacy));
  await seed(page, raw);
  await openMore(page, "library");
  const rows = page.locator(".scheme");
  await expect(rows.locator("strong")).toHaveText(["腿臀训练", "腿臀训练", "腿臀训练"]);
  await expect(rows.nth(0)).toContainText("18-39岁-居家版 · 第 1 段 · 第 1 周");
  await expect(rows.nth(2)).toContainText("18-39岁-纯徒手版 · 第 1 周");
  await expect(rows.nth(2)).not.toContainText("第 1 段");
  const secondWeek = rows.filter({ hasText: "18-39岁-居家版 · 第 1 段 · 第 2 周" });
  await expect(secondWeek).not.toContainText(later.source.offlineId!);
  await expect(secondWeek.getByRole("button", { name: "载入" })).toHaveAccessibleDescription(/居家版.*第 2 周/);
  await secondWeek.getByRole("button", { name: "载入" }).click();
  await expect(page.locator(".today")).toContainText("第 2 周");
  expect(await stored(page)).toBe(raw);
});

test("旧库拒绝时就地说明本次原因，不误导用户导出另一节课", async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 640 });
  await page.goto(APP);
  const bar: Course = { ...original, source: { ...original.source, variant: "low-bar" } };
  const senior: Course = { ...sample, age: "a65", source: { ...sample.source, product: "65岁以上-椅子辅助版" } };
  const raw = JSON.stringify([bar, senior, original].map(legacy));
  await seed(page, raw);
  await openMore(page, "library");
  const loadRow = (i: number) => page.locator(".scheme").nth(i).getByRole("button", { name: "载入" }).click();
  const failure = page.getByRole("alert");
  const download = page.getByRole("button", { name: "导出课程 JSON" });
  await loadRow(0);
  await expect(failure).toContainText("每次核对器材和场地");
  await expect(failure).toContainText("当前没有载入课程");
  await expect(download).toBeDisabled();
  await loadCourse(page, { ...sample, name: "我的原课" }, "我的原课");
  await openMore(page, "library");
  await expect(failure).toHaveCount(0);
  await loadRow(0);
  await expect(failure).toContainText("每次核对器材和场地");
  await expect(failure).toContainText("我的原课");
  await loadRow(1);
  await expect(failure).toContainText("缺少新版陪护要求");
  await expect(failure).not.toContainText("核对器材");
  await expect(failure).toContainText("我的原课");
  await expect(failure).toBeInViewport();
  const [file] = await Promise.all([page.waitForEvent("download"), download.click()]);
  const current: Course = JSON.parse(readFileSync(await file.path(), "utf8"));
  expect(current.name).toBe("我的原课");
  expect(current.presentation?.sequencer?.voiceBake).toBe(true);
  await loadRow(2);
  await expect(page.locator(".today h1")).toHaveText("腿臀训练");
  await openMore(page, "library");
  await expect(failure).toHaveCount(0);
  expect(await stored(page)).toBe(raw);
});

test("已编辑的同名模板课保留自取名与原成品周次，不再当作原主课", async ({ page }) => {
  await page.goto(APP);
  const edited = (week: number): Course => ({
    ...original, name: "我的自选", edited: true, source: { ...original.source, week },
  });
  await seed(page, JSON.stringify([legacy(edited(1)), legacy(edited(2))]));
  await openMore(page, "library");
  const rows = page.locator(".scheme");
  await expect(rows.locator("strong")).toHaveText(["我的自选", "我的自选"]);
  await expect(rows.first()).toContainText("18-39岁-居家版 · 第 1 段 · 第 1 周");
  await expect(rows.last()).toContainText("第 2 周");
  await expect(rows.first()).not.toContainText("腿臀训练");
  await rows.last().getByRole("button", { name: "载入" }).click();
  await openMore(page, "export");
  await expect(page.locator("[data-export-course]")).toHaveText("我的自选");
  const [srt] = await Promise.all([page.waitForEvent("download"), page.locator('[data-export="srt"]').click()]);
  expect(srt.suggestedFilename()).toMatch(/我的自选.*18-39岁-居家版.*第2周/);
  expect(srt.suggestedFilename()).not.toContain(original.source.offlineId!);
});

test("同名手写课和不同设置分别保留，重复保存相同内容不改原件", async ({ page }) => {
  await page.goto(APP);
  const manual = { ...sample, name: "我自己取的课名" };
  const edited: Course = { ...manual, edited: true, blocks: [{ kind: "sets", items: [sample.blocks[0].items[0]] }] };
  await loadCourse(page, manual, manual.name);
  await openMore(page, "library");
  await save(page);
  const raw = await stored(page);
  await save(page);
  await expect(page.getByText("这份课程和设置已保存在本机。")).toBeVisible();
  expect(await stored(page)).toBe(raw);
  await openSettings(page);
  await page.locator('input[data-setting="voiceBake"]').uncheck();
  await openMore(page, "library");
  await save(page);
  await loadCourse(page, edited, edited.name);
  await expect(page.getByText(/已手动修改.*不作加量依据/)).toBeVisible();
  await openMore(page, "library");
  await save(page);
  await expect(page.locator(".scheme strong")).toHaveText([manual.name, manual.name, manual.name]);
  await expect(page.locator(".scheme").filter({ hasText: manual.source.product })).toHaveCount(0);
  await expect(page.locator(".scheme").first()).toContainText("已手动修改");
  await expect(page.locator(".scheme").nth(1)).not.toContainText("已手动修改");
  await reloadScheme(page, 0, edited);
  expect(await reloadScheme(page, 1, manual)).toMatchObject({ voiceBake: false });
  expect(await reloadScheme(page, 2, manual)).toMatchObject({ voiceBake: true });
});

test("旧库读不全时禁止写回，重读后还能载入完整条目", async ({ page }) => {
  await page.goto(APP);
  await loadCourse(page, sample, sample.name);
  const valid = legacy(original);
  for (const raw of ["{", "{}", JSON.stringify([valid, { ...valid, course: null }])]) {
    await seed(page, raw);
    await openMore(page, "library");
    await expect(page.getByRole("alert")).toContainText("已暂停保存和删除");
    await expect(page.getByRole("button", { name: "保存到本机" })).toBeDisabled();
    expect(await stored(page)).toBe(raw);
  }
  await expect(page.locator(".scheme")).toHaveCount(1);
  await expect(page.getByRole("button", { name: "删除" })).toBeDisabled();
  await seed(page, JSON.stringify([valid]));
  await page.getByRole("button", { name: "重新读取方案库" }).click();
  await expect(page.getByRole("alert")).toHaveCount(0);
  await reloadScheme(page, 0, original);
});

test("方案库在别处更新或存储写入失败时，列表不误增、不误删", async ({ page }) => {
  await page.goto(APP);
  await loadCourse(page, sample, sample.name);
  await seed(page, JSON.stringify([legacy(original)]));
  await openMore(page, "library");
  const rows = page.locator(".scheme");
  const updated = JSON.stringify([legacy(part(2, "b")), legacy(original)]);
  await seed(page, updated);
  await rows.first().getByRole("button", { name: "删除" }).click();
  await expect(page.getByText(/本机方案库有变化/)).toBeVisible();
  await expect(rows).toHaveCount(2);
  expect(await stored(page)).toBe(updated);
  await page.evaluate(k => {
    const write = Storage.prototype.setItem;
    Storage.prototype.setItem = function (name, value) {
      if (name === k) throw new DOMException("磁盘已满", "QuotaExceededError");
      write.call(this, name, value);
    };
  }, key);
  await save(page);
  await expect(page.getByText(/未能保存到本机/)).toBeVisible();
  await expect(rows).toHaveCount(2);
  await rows.last().getByRole("button", { name: "删除" }).click();
  await expect(page.getByText(/未能删除/)).toBeVisible();
  await expect(rows).toHaveCount(2);
  expect(await stored(page)).toBe(updated);
});
