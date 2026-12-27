import { expect, test } from "@playwright/test";
import { readFileSync } from "node:fs";
import type { Course } from "@yangxia/course-core";
import { APP, liveButton, loadCourse, openMore, openSettings, startLive } from "./ui.ts";

const sample = (): Course => JSON.parse(readFileSync(new URL("../../../contracts/fixtures/courses/alternating.json", import.meta.url), "utf8"));

test("器材专属课程和旧低杠动作只在能现场核对的手机上开练", async ({ page }) => {
  await page.goto(APP);
  for (const [id, variant] of [["a13-bar-row"], ["low-bar-row"], ["gym-flat-press"], ["gym-low-cable-row"], ["squat", "low-bar"], ["squat", "swap-row"]]) {
    const c = sample();
    c.blocks[0].items[0] = { exercise: id, name: "测试", mode: "reps", reps: 2, rest: 60, tempo: { start: "up", up: 1, down: 2 }, quote: ["样例"] };
    if (variant) c.source.variant = variant;
    await loadCourse(page, c);
    await expect(page.getByText(/请在新版安卓端选课/)).toBeVisible();
    await expect(page.locator("[data-start]")).toHaveCount(0);
  }
});

test("青少年离线课提醒撞头与天热，天热调整课不能在离线端开始或导出", async ({ page }) => {
  const c: Course = JSON.parse(readFileSync(new URL("../../../contracts/fixtures/courses/ok-a13-bw-w1-a.json", import.meta.url), "utf8"));
  await page.goto(APP);
  c.source.variant = "hot";
  await loadCourse(page, c);
  await expect(page.getByText(/天热少一组需要核对今天的安排/)).toBeVisible();
  await expect(page.locator("[data-start],[data-open-export]")).toHaveCount(0);
  delete c.source.variant;
  await loadCourse(page, c);
  await expect(page.getByText(/今天撞过头就不练.*天热时别照整量练/)).toBeVisible();
  await expect(page.locator("[data-start]")).toBeEnabled();
});

test("交替动作的今天和导出页随报数开关更新，始终保留起始侧", async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 640 });
  await page.goto(APP);
  const c = sample();
  await loadCourse(page, c, "腿臀训练");
  const voice = page.getByText(/语音报总数，不念左右/);
  for (const enabled of [false, true, false]) {
    await openSettings(page);
    await page.getByRole("checkbox", { name: "语音报数", exact: true }).setChecked(enabled);
    await page.locator('[data-nav="today"]').click();
    await expect(page.getByText(/每侧 12 次，共 24 次.*先右腿配左手/)).toBeVisible();
    await expect.soft(voice).toHaveCount(enabled ? 1 : 0);
    await expect(page.getByText(/先看清从哪边开始，每做一次换一边/)).toBeVisible();
    await page.locator("[data-open-export]").click();
    await expect(page.getByText(/每次换边，先右腿配左手/)).toBeVisible();
    await expect.soft(voice).toHaveCount(enabled ? 1 : 0);
    await expect(page.getByText(/已关闭语音报数/)).toHaveCount(enabled ? 0 : 1);
  }
});

test("交替预览与导出说明，暂停时用手动卡按组计数", async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 640 });
  await page.goto(APP);
  const c = sample();
  addCard(c, 0);
  await loadCourse(page, c, "腿臀训练");
  await expect(page.getByText(/每侧 12 次，共 24 次/)).toBeVisible();
  await openMore(page, "export");
  await expect(page.getByText(/先右腿配左手。语音报总数/)).toBeVisible();
  await expect(page.locator("[data-media-scope]")).toContainText("平板肩点请到「今天」看手动卡和顺序");
  await startLive(page);
  await liveButton(page, "[data-pause]").click();
  await page.getByRole("button", { name: "肩点卡" }).click();
  const card = page.getByRole("dialog", { name: "手动换侧" });
  const done = card.getByRole("button", { name: "这组做完了" });
  await expect(card.getByText("本次已做 0 / 2 组")).toBeVisible();
  await done.press("Space");
  await expect(card.getByText("本次已做 1 / 2 组")).toBeVisible();
  await done.click();
  await expect(done).toBeDisabled();
  await card.getByRole("button", { name: "撤销上一组" }).click();
  await card.getByRole("button", { name: "关闭，保持暂停" }).click();
  await expect(liveButton(page, "[data-resume]")).toBeVisible();
  await page.getByRole("button", { name: "肩点卡" }).click();
  await expect(card.getByText("本次已做 1 / 2 组")).toBeVisible();
});

function addCard(c: Course, at: number) {
  c.coaching = { manualAlternate: {
    exercise: "shoulder-tap", at, name: "平板肩点·跪姿", level: 1, sets: 2, reps: 10, rest: 60,
    cues: { how: "测试做法", points: "测试要点", errors: "测试纠正", force: "测试发力", breath: "碰到停一下，把气呼完" },
    quote: ["测试原文"],
  } };
}

test("末尾肩点在正常结束后可查，报告不适立即收起", async ({ page }) => {
  await page.goto(APP);
  const c = sample();
  addCard(c, 1);
  Object.assign(c.blocks[0].items[0], { sets: 1, reps: 1 });
  await loadCourse(page, c, "腿臀训练");
  await startLive(page);
  const open = page.getByRole("button", { name: "肩点卡" });
  await expect(open).toBeVisible({ timeout: 25000 });
  await open.click();
  await expect(page.getByText("本次已做 0 / 2 组")).toBeVisible();
  await expect(page.getByRole("dialog", { name: "手动换侧" }).locator("[data-safety]")).toContainText("120");
  await page.getByRole("button", { name: "关闭", exact: true }).click();
  await page.locator('[data-symptom="pain"]').click();
  await expect(open).toHaveCount(0);
});
