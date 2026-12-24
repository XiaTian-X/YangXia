import { expect, test } from "@playwright/test";
import { readFileSync } from "node:fs";
import type { Course } from "@yangxia/course-core";
import { APP, discardRecord, endLive, loadCourse, openMore, startLive } from "./ui.ts";

function legacy(): Course {
  return {
    schema: "yangxia.course/1", id: "c_oldnames", name: "18-39 居家 · 第 1 周 · D 日", age: "a18",
    source: { product: "18-39岁-居家版", plan: "yangxia.plans/1", segment: 1, week: 1, day: "D",
      type: "标准", phase: "起始", offlineId: "a".repeat(32) },
    offlineFollow: [{ at: 0, name: "动感单车", reason: "播放开始前 · 按当周安排另做" }],
    blocks: [{ kind: "circuit", rounds: 1, restBetweenRounds: 30, items: [
      { exercise: "plank", name: "平板支撑", mode: "timed", duration: 5, rest: 0, quote: ["样例原文"] },
    ] }],
    presentation: { sequencer: { music: "none", preCountdown: false, voiceEngine: "embedded" } },
  };
}

test("整课、录报数声、预览与实际下载共用课名，文件只包含自动部分", async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 640 });
  await page.goto(APP);
  const c = legacy();
  await loadCourse(page, c, "全身循环");
  await expect(page.locator(".today h1")).toHaveText("全身循环");
  await expect(page.locator("[data-course-details]")).toHaveText("综合");
  await expect(page.locator("[data-follow]")).toContainText("动感单车");
  await expect(page.locator("main")).not.toContainText("D 日");
  await openMore(page, "voice");
  await expect(page.getByRole("heading", { name: "全身循环 · 综合" })).toBeVisible();
  await openMore(page, "export");
  await expect(page.locator("[data-export-course]")).toHaveText("全身循环");
  await expect(page.locator("[data-media-scope]")).toContainText("文件不含动感单车");
  await expect(page.locator("canvas.hud")).toHaveAccessibleName(/全身循环.*自动跟练/);
  await page.evaluate(() => {
    const seen = new Set<string>();
    Object.assign(window, { seen });
    const proto = OffscreenCanvasRenderingContext2D.prototype;
    proto.fillText = new Proxy(proto.fillText, {
      apply(fn, ctx, args) { seen.add(args[0]); return Reflect.apply(fn, ctx, args); },
    });
  });
  let stem = "";
  for (const kind of ["srt", "wav", "webm"]) {
    const [file] = await Promise.all([page.waitForEvent("download"), page.locator(`[data-export="${kind}"]`).click()]);
    const name = file.suggestedFilename();
    if (!stem) stem = name.slice(0, -4);
    expect(name).toBe(stem + "." + kind);
    expect(name).toContain("全身循环");
    expect(name).toContain("自动跟练");
    expect(name).not.toMatch(/动感单车|D[ _]?日|a{32}/);
    if (kind === "srt") {
      const text = readFileSync(await file.path(), "utf8");
      expect(text).toMatch(/平板支撑.*计时结束/);
      expect(text).not.toMatch(/全身循环|动感单车|D 日/);
    }
  }
  const drawn = await page.evaluate(() => [...(window as unknown as { seen: Set<string> }).seen].join("\n"));
  expect(drawn).toContain("全身循环 · 综合 · 仅自动跟练");
  expect(drawn).not.toMatch(/动感单车|D 日/);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(320);
});

test("半量与未知清单不承诺额外有氧，换课后不残留旧标题", async ({ page }) => {
  await page.goto(APP);
  const c = legacy();
  c.source.half = true;
  c.offlineFollow![0].reason = "本次半量，先跳过，不照整量补做。";
  await loadCourse(page, c, "全身循环 · 综合 · 半量");
  await openMore(page, "export");
  await expect(page.locator("[data-media-scope]")).toContainText("不照全量补做");
  delete c.offlineFollow;
  delete c.source.half;
  await loadCourse(page, c, "全身循环");
  await expect(page.locator("[data-follow-notice]")).toContainText("旧课可能缺少");
  await openMore(page, "export");
  await expect(page.locator("[data-media-scope]")).toContainText("旧课可能缺少");
  await expect(page.locator("main")).not.toContainText("动感单车");
  await loadCourse(page, { ...c, source: { ...c.source, day: "B+C", type: "减量" } }, "上肢推拉合练");
  await expect(page.locator(".today h1")).toHaveText("上肢推拉合练");
  await expect(page.locator("[data-course-details]")).toContainText("减量周");
  await expect(page.locator("main")).not.toContainText("全身循环");
});

test("全身循环的本次空清单与旧课不同，后续部分不据此推断前置有氧", async ({ page }) => {
  await page.goto(APP);
  const c = legacy();
  c.offlineFollow = [];
  const check = "未能核对另做项目，请查看原安排。";
  await loadCourse(page, c, "全身循环");
  await expect(page.locator("[data-follow-notice]")).toHaveText(check);
  await openMore(page, "export");
  await expect(page.locator("[data-media-scope]")).toContainText(check);
  await expect(page.locator("main")).not.toContainText(/旧课可能缺少|动感单车/);
  await page.locator('[data-nav="today"]').click();
  await startLive(page);
  await endLive(page);
  await expect(page.locator("[data-done]")).toContainText(check);
  await discardRecord(page);
  c.coaching = { part: { n: 2, of: 2 } };
  await loadCourse(page, c, "全身循环");
  await expect(page.locator("[data-follow-notice], [data-follow]")).toHaveCount(0);
  await openMore(page, "export");
  await expect(page.locator("[data-media-scope]")).not.toContainText(/旧课可能缺少|未能核对另做项目|有氧|动感单车/);
  delete c.coaching;
  c.source.variant = "short";
  await loadCourse(page, c, "全身循环");
  await expect(page.locator("[data-follow-notice], [data-open-export]")).toHaveCount(0);
  await openMore(page, "export");
  await expect(page.getByText(/不提供对应的离线音频/)).toBeVisible();
  await expect(page.locator("[data-export]")).toHaveCount(0);
});

test("握力调整版从旧文件和方案库载入均不提供离线媒体，半量仍能导出", async ({ page }) => {
  await page.goto(APP);
  const c = legacy();
  c.source.product = "18-39岁-纯徒手版";
  c.source.variant = "grip";
  c.offlineFollow = [];
  await loadCourse(page, c, "全身循环");
  await expect(page.locator("[data-open-export]")).toHaveCount(0);
  await openMore(page, "library");
  await page.getByRole("button", { name: "保存到本机" }).click();
  await loadCourse(page, { ...legacy(), source: { ...legacy().source, half: true } }, "全身循环 · 综合 · 半量");
  await openMore(page, "export");
  await expect(page.locator("[data-export]")).toHaveCount(3);
  await openMore(page, "library");
  await page.getByRole("button", { name: "载入" }).click();
  await expect(page.locator("[data-course-details]")).toContainText("握力");
  await openMore(page, "export");
  await expect(page.getByText(/不提供对应的离线音频/)).toBeVisible();
  await expect(page.locator("[data-export]")).toHaveCount(0);
});

test("从休息段预览切到同名新课，整帧回到初始状态并保留标题和画面设置", async ({ page }) => {
  await page.goto(APP);
  const c = legacy();
  c.presentation = { sequencer: { background: "green", layout: "center", motionFigure: false } };
  c.blocks = [{ kind: "sets", items: [{ ...c.blocks[0].items[0], sets: 2, rest: 30 }] }];
  await loadCourse(page, c, "全身循环");
  await openMore(page, "export");
  const picture = () => page.locator("canvas.hud").evaluate(async canvas => {
    await document.fonts.ready;
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    return (canvas as HTMLCanvasElement).toDataURL();
  });
  const ready = await picture();
  await page.locator('[data-stage*="-rest-"]').first().click();
  expect((await picture()) !== ready).toBe(true);
  c.source.week = 2;
  await loadCourse(page, c, "全身循环");
  await expect(page.locator(".today")).toContainText("第 2 周");
  await openMore(page, "export");
  await expect.poll(async () => (await picture()) === ready).toBe(true);
});

test("最低可行只列实收项目，当天调整不提供离线媒体", async ({ page }) => {
  await page.goto(APP);
  const c = legacy();
  c.source.variant = "minimum-squat";
  c.source.day = "A";
  c.offlineFollow = [];
  c.blocks = [{ kind: "sets", items: [{ exercise: "squat", name: "徒手深蹲", mode: "reps",
    sets: 1, reps: 1, tempo: { start: "down", down: 2, up: 1 }, rest: 0, quote: ["样例"] }] }];
  await loadCourse(page, c, "徒手深蹲");
  await expect(page.locator(".today h1")).toHaveText("徒手深蹲");
  await expect(page.locator("[data-course-details]")).toContainText("最低可行");
  await expect(page.locator("[data-open-export]")).toHaveCount(0);
  await openMore(page, "export");
  await expect(page.getByText(/不提供对应的离线音频/)).toBeVisible();
  await expect(page.locator("[data-export]")).toHaveCount(0);
});
