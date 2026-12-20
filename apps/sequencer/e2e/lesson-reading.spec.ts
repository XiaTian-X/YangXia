import { expect, test, type Page } from "@playwright/test";
import preact from "@preact/preset-vite";
import { fileURLToPath } from "node:url";
import { build } from "vite";
import type { Course, CourseItem } from "@yangxia/course-core";
import { APP, endLive, liveButton, loadCourse, startLive } from "./ui.ts";

const practice = {
  posture: "姿势原文", text: "呼吸练习正文。".repeat(45) + "原文末句。",
  inhale: 4, exhale: 6, count: 6, reminders: [{ id: "one", text: "呼吸练习的提醒原文。" }],
};
const move: CourseItem = {
  exercise: "squat", name: "徒手深蹲", mode: "reps", reps: 2,
  tempo: { start: "down", down: 2, up: 1 }, rest: 10, quote: ["样例原文"], figure: "squat",
  cues: { breath: "第一项呼吸原文。", how: "第一项做法原文。".repeat(30), points: "两条要点的原文。",
    errors: "这里是常见错误原文。".repeat(24), force: "第一项发力原文。" },
};
const course: Course = {
  schema: "yangxia.course/1", id: "c_lesson02", name: "教学阅读样例", age: "a18",
  source: { product: "18-39岁-居家版", week: 1, day: "A", plan: "yangxia.plans/1" },
  coaching: {
    training: true, breathing: practice,
    explain: { charsPerSecond: 4, reminders: [
      { id: "before", at: "start", text: "开头提醒。" }, { id: "after", at: "end", text: "结束提醒。" },
    ] },
  },
  blocks: [{ kind: "circuit", rounds: 2, items: [
    move, { ...move, cues: { ...move.cues!, how: "同名第二项做法原文。", breath: undefined } },
  ] }],
  presentation: { sequencer: { voiceEngine: "embedded", music: "none", preCountdown: true } },
};

// 只在内存挂载实际组件，单独验证折叠范围。Today 的开练接线在整合后另验。
test("练前卡可用键盘查阅，姿势和提醒常驻，手动卡与无教学的课不重复出现", async ({ page }) => {
  const entry = fileURLToPath(new URL("./lesson-card-entry.js", import.meta.url));
  const bundle = await build({
    configFile: false, logLevel: "error",
    plugins: [preact(), {
      name: "lesson-card-fixture",
      resolveId: id => id === entry ? entry : null,
      load: id => id === entry ? `
        import { h, render } from "preact";
        import { BreathingLesson } from "../src/ui/BreathingLesson.tsx";
        import "../src/styles.css";
        window.showLesson = course => render(h(BreathingLesson, { course }), document.body);
      ` : null,
    }],
    build: { write: false, lib: { entry, name: "LessonFixture", formats: ["iife"] } },
  });
  await page.context().setOffline(true);
  await page.setViewportSize({ width: 320, height: 540 });
  await page.setContent('<html lang="zh-CN"><body></body></html>');
  for (const out of Array.isArray(bundle) ? bundle : [bundle]) {
    if (!("output" in out)) continue;
    for (const part of out.output) {
      if (part.type === "chunk") await page.addScriptTag({ content: part.code });
      else if (part.fileName.endsWith(".css")) await page.addStyleTag({ content: String(part.source) });
    }
  }
  const show = (c: Course) => page.evaluate(value => {
    (window as unknown as { showLesson: (value: Course) => void }).showLesson(value);
  }, c);
  await show(course);
  const card = page.locator("[data-breathing-lesson]");
  await expect(card.getByText(practice.posture)).toBeVisible();
  await expect(card.getByText(practice.reminders[0].text)).toBeVisible();
  await expect(card.getByText(practice.text)).toBeHidden();
  await card.locator("summary").press("Space");
  await expect(card.getByText(practice.text)).toBeVisible();
  await expect(card.locator("audio, button, input")).toHaveCount(0);
  await show({ ...course, age: "a65", coaching: { ...course.coaching,
    seniorGuide: { soloAllowed: false },
    manualStand: { exercise: "a65-01-sit-to-stand", name: "坐站起", sets: 1, reps: 2, rest: 10,
      down: 2, cues: move.cues!, quote: ["原文"] },
  } });
  await expect(card).toHaveCount(0);
  await show({ ...course, coaching: undefined });
  await expect(card).toHaveCount(0);
});

async function checkLayout(page: Page) {
  await expect(liveButton(page, "[data-resume]")).toBeInViewport({ ratio: 1 });
  await expect(page.locator("[data-live] .disc").filter({ visible: true })).toHaveText(
    "未经专业审核，不是医学建议，不能替代医生的判断。疼、头晕、胸闷马上停下。");
  const problems = await page.locator("[data-live]").evaluate(root => {
    const errors: string[] = [];
    const panels = [".live-head", ".live-figure", ".ring", ".lesson-text", ".lesson-reminders", ".live-next",
      ".controls", ".live-foot", ".live-list", ".live-end"];
    const boxes: [string, DOMRect][] = [];
    for (const name of panels) {
      for (const el of root.querySelectorAll<HTMLElement>(name)) {
        if (!el.getClientRects().length) continue;
        const rect = el.getBoundingClientRect();
        if (rect.width < 1 || rect.height < 1 || rect.left < -1 || rect.top < -1 ||
          rect.bottom > innerHeight + 1 || rect.right > innerWidth + 1) errors.push(name + " 越界");
        for (const [other, r] of boxes) {
          if (Math.min(r.right, rect.right) > Math.max(r.left, rect.left) + 1 &&
              Math.min(r.bottom, rect.bottom) > Math.max(r.top, rect.top) + 1) errors.push(name + " 重叠 " + other);
        }
        boxes.push([name, rect]);
      }
    }
    for (const el of root.querySelectorAll<HTMLElement>(".lesson-text, .lesson-reminders")) {
      if (el.scrollWidth > el.clientWidth || el.clientHeight < parseFloat(getComputedStyle(el).lineHeight)) errors.push("原文不可读");
    }
    return errors;
  });
  expect(problems, JSON.stringify(page.viewportSize())).toEqual([]);
}

test("长文滚动保留倒计时、动图和提醒，暂停跳到相邻讲解后切换原文", async ({ page }) => {
  await page.goto(APP);
  await loadCourse(page, course, course.name);
  await startLive(page);
  const live = page.locator("[data-live]");
  const text = live.locator(".lesson-text");
  const reminders = live.locator(".lesson-reminders");
  await expect(live).toHaveAttribute("data-lesson", "breathing");
  await liveButton(page, "[data-pause]").click();
  await expect(text).toContainText(practice.posture);
  await expect(text).toContainText(practice.text);
  await expect(reminders).toHaveText(practice.reminders[0].text);
  await expect(live.locator(".live-figure")).toHaveAttribute("data-fig", "1", { timeout: 10_000 });
  await page.evaluate(() => { document.documentElement.style.fontSize = "24px"; });
  for (const [width, height] of [[320, 480], [390, 844], [640, 320], [844, 390], [820, 1180], [1440, 900]]) {
    await page.setViewportSize({ width, height });
    await checkLayout(page);
  }
  await page.setViewportSize({ width: 360, height: 640 });
  const count = await live.locator("[data-count]").innerText();
  await text.evaluate(el => { el.scrollTop = el.scrollHeight; });
  expect(await text.evaluate(el => el.scrollTop)).toBeGreaterThan(0);
  await expect(reminders).toBeInViewport({ ratio: 1 });
  await expect(live.locator("[data-count]")).toHaveText(count);
  await page.keyboard.press("ArrowRight");
  await expect(live).toHaveAttribute("data-lesson", "explain");
  await expect(text).toContainText(move.cues!.how);
  expect(await text.evaluate(el => el.scrollTop)).toBe(0);
  await expect(reminders.locator("p")).toHaveText(["开头提醒。", "结束提醒。"]);
  await text.evaluate(el => {
    el.scrollTop += el.querySelector(".lesson-errors")!.getBoundingClientRect().top - el.getBoundingClientRect().top + 80;
  });
  await expect(text.getByRole("heading", { name: "常见错误，请避免" })).toBeInViewport({ ratio: 1 });
  await expect(text.locator(".lesson-errors p")).toHaveText(move.cues!.errors);
  await checkLayout(page);
  await page.keyboard.press("ArrowRight");
  await expect(text).toContainText("同名第二项做法原文。");
  await expect(text).not.toContainText("第一项呼吸原文。");
  expect(await text.evaluate(el => el.scrollTop)).toBe(0);
  await page.keyboard.press("ArrowRight");
  await expect(live).toHaveAttribute("data-mode", "prep");
  await expect(text).toHaveCount(0);
  await endLive(page);
});

test("无动图时横屏可单独滚动长提醒，阅读不改变暂停状态", async ({ page }) => {
  await page.setViewportSize({ width: 640, height: 320 });
  await page.goto(APP);
  const long = "提醒原文。".repeat(32) + "最后一句提醒。";
  const plain: Course = {
    ...course, blocks: [{ kind: "sets", items: [{ ...move, figure: undefined }] }],
    coaching: { ...course.coaching, breathing: { ...practice, reminders: [{ id: "long", text: long }] } },
  };
  await loadCourse(page, plain, plain.name);
  await startLive(page);
  await liveButton(page, "[data-pause]").click();
  await expect(page.locator("[data-live] .live-figure")).toBeHidden();
  await checkLayout(page);
  const notice = page.getByRole("region", { name: "本段提醒" });
  await expect(notice).toHaveText(long);
  await notice.focus();
  await page.keyboard.press("End");
  await expect.poll(() => notice.evaluate(el => el.scrollTop)).toBeGreaterThan(0);
  expect(await page.locator(".lesson-text").evaluate(el => el.scrollTop)).toBe(0);
  await expect(liveButton(page, "[data-resume]")).toBeVisible();
  await endLive(page);
});
