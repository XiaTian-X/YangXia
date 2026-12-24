import { expect, test, type Page } from "@playwright/test";
import type { Course } from "@yangxia/course-core";
import { courseDisplay } from "../src/live/course-display.ts";
import { APP, endLive, liveButton, loadCourse, startLive } from "./ui.ts";

const part: Course = {
  schema: "yangxia.course/1", id: "c_livename", name: "旧课名样例", age: "a18",
  source: { product: "18-39岁-居家版", week: 1, day: "A", plan: "yangxia.plans/1",
    templates: "v2026.12.13", phase: "起始", type: "标准", segment: 1 },
  coaching: { part: { n: 1, of: 2 } },
  blocks: [{ kind: "sets", items: [
    { exercise: "squat", name: "徒手深蹲", mode: "reps", reps: 12, sets: 2, rest: 30,
      tempo: { start: "down", down: 2, up: 1 }, quote: ["样例原文"], figure: "squat" },
  ] }],
  presentation: { sequencer: { preCountdown: false, music: "none", voiceEngine: "embedded" } },
};

async function openPaused(page: Page, course: Course) {
  await page.goto(APP);
  const { label } = courseDisplay(course);
  await loadCourse(page, course, label);
  await startLive(page);
  const live = page.locator("[data-live]");
  await expect(live).toHaveAccessibleName(`跟练：${label}`);
  await expect(liveButton(page, "[data-pause]")).toBeFocused();
  await page.keyboard.press("Space");
  await expect(liveButton(page, "[data-resume]")).toBeVisible();
  return live;
}

test("分段课首屏显示课名、类别与部分，暂停换段只更新当前动作", async ({ page }) => {
  const live = await openPaused(page, part);
  const course = live.locator("[data-live-course]");
  const action = live.getByRole("heading", { level: 2 });
  await expect(course.getByRole("heading", { level: 1 })).toHaveText("腿臀训练");
  await expect(course).toContainText("力量");
  await expect(course).toContainText("第 1 部分，共 2 部分");
  await expect(course).not.toHaveAttribute("aria-live", /polite|assertive/);
  await expect(action).toHaveText("徒手深蹲");
  await expect(live.locator("[data-phase]")).toContainText(/吸气|呼气/);

  for (const [width, height] of [[320, 480], [390, 664], [640, 320], [780, 300], [820, 1180], [1440, 900]]) {
    await page.setViewportSize({ width, height });
    for (const selector of ["[data-live-course]", ".title", ".clock", "[data-phase]", ".ring", "[data-end]", "[data-resume]", ".live-foot"]) {
      await expect(liveButton(page, selector)).toBeInViewport({ ratio: 0.99 });
    }
    const clipped = await live.locator(".live-head").evaluate(head =>
      [...head.querySelectorAll<HTMLElement>("h1, h2, .live-course, .top, .segs-row")]
        .filter(el => el.scrollWidth > el.clientWidth + 1 || el.scrollHeight > el.clientHeight + 1)
        .map(el => el.className || el.tagName));
    expect(clipped, `${width}×${height} 页首无裁切`).toEqual([]);
  }
  await expect(live.getByRole("complementary", { name: "跟练段落" })).toBeVisible();
  await page.keyboard.press("ArrowRight");
  await expect(action).toHaveText("组间休息");
  await expect(live).toHaveAccessibleName(`跟练：${courseDisplay(part).label}`);
  await expect(course).toContainText("第 1 部分，共 2 部分");
  await endLive(page);
});

test("自建长课名保留原文，窄屏可查看动作和操作结束", async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 480 });
  const name = "自编练习".repeat(14);
  const live = await openPaused(page, { ...part, name, source: { product: "自建", week: 1 }, coaching: undefined });
  const heading = live.getByRole("heading", { level: 1 });
  await expect(heading).toHaveText(name);
  expect(await heading.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
  await expect(live.getByRole("heading", { name: "徒手深蹲" })).toBeInViewport();
  await expect(liveButton(page, "[data-resume]")).toBeInViewport();
  await endLive(page);
});

test("培训标识和分段可同时读取，教学提醒仍留在屏内", async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 480 });
  const live = await openPaused(page, {
    ...part, coaching: { ...part.coaching, training: true, breathing: {
      posture: "姿势原文", text: "呼吸练习原文。".repeat(25), inhale: 4, exhale: 6, count: 5,
      reminders: [{ id: "sample", text: "练习提醒原文。" }],
    } },
  });
  await expect(live.locator("[data-live-course]")).toContainText(/培训.*第 1 部分，共 2 部分/);
  await expect(live.getByRole("heading", { level: 2 })).toHaveText("呼吸练习");
  await expect(live.getByRole("region", { name: "本段提醒" })).toBeInViewport({ ratio: 1 });
  await expect(live.locator(".lesson-text")).toBeInViewport({ ratio: 1 });
  await endLive(page);
});
