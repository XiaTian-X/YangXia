import { expect, test, type Page } from "@playwright/test";
import type { Course, CourseItem } from "@yangxia/course-core";
import { APP, loadCourse, openMore } from "./ui.ts";

const squat: CourseItem = { exercise: "squat", name: "徒手深蹲", mode: "reps", sets: 1, reps: 3,
  tempo: { start: "down", down: 2, up: 1 }, rest: 5, quote: ["样例"], figure: "squat" };
const plank: CourseItem = { exercise: "plank", name: "平板支撑", mode: "timed", sets: 1,
  duration: 6, rest: 0, quote: ["样例"], figure: "plank" };
const course = (id: string, ...items: CourseItem[]): Course => ({
  schema: "yangxia.course/1", id, name: "缩略图测试", age: "a18",
  source: { product: "18-39岁-居家版", week: 1, plan: "yangxia.plans/1" },
  blocks: [{ kind: "sets", items }],
});
const first = course("c_examplet1", squat);
const second = course("c_examplet2", plank);
const row = (page: Page, i = 0) => page.locator(`[data-move="${i}"]`);

async function picture(page: Page, name: string, i = 0) {
  const move = row(page, i);
  await expect(move.locator(".name")).toHaveText(name);
  const canvas = move.locator(".thumb canvas");
  await expect(canvas).toBeVisible({ timeout: 20_000 });
  return canvas.evaluate((c: HTMLCanvasElement) => {
    const pixels = c.getContext("2d")!.getImageData(0, 0, c.width, c.height).data;
    if (!pixels.some(x => x !== 0)) throw new Error("起始姿势为空");
    return c.toDataURL();
  });
}

async function placeholder(page: Page) {
  await expect(row(page).locator(".name")).toHaveText("平板支撑");
  await expect(row(page).locator(".thumb svg")).toBeVisible();
  await expect(row(page).locator(".thumb canvas")).toBeHidden();
  expect(await row(page).locator(".thumb canvas").evaluateAll(nodes => nodes.every(node => {
    const c = node as HTMLCanvasElement;
    return !c.getContext("2d")!.getImageData(0, 0, c.width, c.height).data.some(x => x !== 0);
  }))).toBe(true);
}

test("换课时预载未完成就撤下旧图，完成后显示新动作", async ({ page }) => {
  await page.clock.install();
  await page.goto(APP);
  await loadCourse(page, first);
  const previous = await picture(page, squat.name);
  // 挂起异步预载回调，文件和页面状态照常更换。
  await page.clock.pauseAt(new Date(await page.evaluate(() => Date.now() + 1000)));
  await page.setInputFiles("input[data-input=course]", {
    name: "平板支撑.json", mimeType: "application/json", buffer: Buffer.from(JSON.stringify(second)),
  });
  await placeholder(page);
  await page.clock.resume();
  expect(await picture(page, plank.name)).not.toBe(previous);
});

test("第二课离屏画布创建失败不残留第一课姿势，重新导入后恢复", async ({ page }) => {
  await page.addInitScript(() => {
    let count = 0;
    window.OffscreenCanvas = class extends OffscreenCanvas {
      constructor(w: number, h: number) {
        if (w === 840 && h === 540 && ++count === 2) throw new Error("测试：第二个动图片段加载失败");
        super(w, h);
      }
    };
  });
  await page.goto(APP);
  await loadCourse(page, first);
  const previous = await picture(page, squat.name);
  await loadCourse(page, second);
  await expect(page.locator("[data-figure-issue]")).toContainText("加载失败");
  await placeholder(page);
  await expect(page.locator("[data-start]")).toBeEnabled();
  await loadCourse(page, second);
  expect(await picture(page, plank.name)).not.toBe(previous);
  await expect(page.locator("[data-figure-issue]")).toHaveCount(0);
});

test("同课同编号换动作和手动改名都按当前位置重核缩略图", async ({ page }) => {
  await page.goto(APP);
  await loadCourse(page, course(first.id, squat, plank));
  const a = await picture(page, squat.name);
  const b = await picture(page, plank.name, 1);
  expect(a).not.toBe(b);
  await loadCourse(page, course(first.id, plank, squat));
  expect(await picture(page, plank.name)).toBe(b);
  expect(await picture(page, squat.name, 1)).toBe(a);
  await openMore(page, "editor");
  await page.locator(".item-head input[type=text]").first().fill("改过的动作");
  await page.locator("[data-nav=today]").click();
  await expect(row(page).locator(".name")).toHaveText("改过的动作");
  await expect(row(page).locator(".thumb svg")).toBeVisible();
  await expect(row(page).locator(".thumb canvas")).toHaveCount(0);
  expect(await picture(page, squat.name, 1)).toBe(a);
});
