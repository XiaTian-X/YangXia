import { expect, test, type Page } from "@playwright/test";
import type { Course } from "@yangxia/course-core";
import { readFileSync } from "node:fs";
import { packCourse } from "../../../packages/course-core/src/package.ts";
import { APP, discardRecord, endLive, openMore, startLive } from "./ui.ts";

// 即使课号、文件名相同，选的也可能是两次不同导出。
const first: Course = {
  schema: "yangxia.course/1", id: "c_examplet1", name: "第一节", age: "a18",
  source: { product: "18-39岁-居家版", week: 1, day: "A" },
  blocks: [{ kind: "sets", items: [{ exercise: "squat", name: "徒手深蹲", mode: "reps", sets: 1,
    reps: 3, tempo: { start: "down", down: 2, up: 1 }, rest: 5, quote: ["样例"] }] }],
  presentation: { sequencer: { voiceEngine: "embedded", music: "none" } },
};
const second: Course = { ...first, name: "第二节",
  blocks: [{ kind: "sets", items: [{ exercise: "plank", name: "平板支撑", mode: "timed", sets: 1,
    duration: 20, rest: 0, quote: ["样例"] }] }],
};
const plain = readFileSync(new URL(APP), "utf8");
const input = 'input[data-input="course"]';
const move = (page: Page) => page.locator('[data-move="0"] .name');

async function choose(page: Page, course: Course, html = false, drop = false) {
  const name = html ? "今天.html" : "今天.json";
  const text = html ? packCourse(plain, course, "2026-11-24").html! : JSON.stringify(course);
  const type = html ? "text/html" : "application/json";
  if (!drop) return page.setInputFiles(input, { name, mimeType: type, buffer: Buffer.from(text) });
  await page.locator(".app").evaluate((app, f) => {
    const dataTransfer = new DataTransfer();
    dataTransfer.items.add(new File([f.text], f.name, { type: f.type }));
    app.dispatchEvent(new DragEvent("drop", { dataTransfer, bubbles: true, cancelable: true }));
  }, { name, text, type });
}

/** 第一份内容已读完，等后面的操作落地后才把成功或失败交给页面。 */
async function delayFirst(page: Page, select: () => Promise<void>, fail = false) {
  await page.evaluate(reject => {
    const original = File.prototype.text;
    File.prototype.text = async function () {
      File.prototype.text = original;
      const text = await original.call(this);
      await new Promise<void>(resolve => {
        window.addEventListener("release-import", () => resolve(), { once: true });
        document.body.dataset.waiting = "yes";
      });
      if (reject) throw new Error("合成文件读取失败");
      return text;
    };
  }, fail);
  await select();
  await expect(page.locator("body")).toHaveAttribute("data-waiting", "yes");
  return () => page.evaluate(async () => {
    delete document.body.dataset.waiting;
    window.dispatchEvent(new Event("release-import"));
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  });
}

test.beforeEach(async ({ page }) => { await page.goto(APP); });

test("选文件和拖入共用先后顺序，旧课的成功、失败与包标识不能回写", async ({ page }) => {
  await choose(page, first);
  await expect(move(page)).toHaveText("徒手深蹲");
  await choose(page, second);
  await expect(move(page)).toHaveText("平板支撑");
  for (const [oldPack, newPack, fail] of [[false, false, false], [true, false, false], [false, true, false], [false, true, true]]) {
    await choose(page, first);
    await expect(move(page)).toHaveText("徒手深蹲");
    const release = await delayFirst(page, () => choose(page, first, oldPack, oldPack), fail);
    await choose(page, second, newPack, newPack);
    await expect(move(page)).toHaveText("平板支撑");
    await expect(page.locator("[data-packaged]")).toHaveCount(newPack ? 1 : 0);
    await release();
    await expect(move(page)).toHaveText("平板支撑");
    await expect(page.locator("[data-packaged]")).toHaveCount(newPack ? 1 : 0);
    await expect(page.getByText("已载入：第二节")).toBeVisible();
    await expect(page).toHaveTitle(newPack ? "养夏 · 第二节" : /编排器/);
  }
});

test("最后所选文件损坏，旧成功或旧失败都不得覆盖当前错误和原课程", async ({ page }) => {
  await choose(page, second, true);
  await expect(page.locator("[data-packaged]")).toBeVisible();
  for (const fail of [false, true]) {
    const release = await delayFirst(page, () => choose(page, first), fail);
    const name = fail ? "损坏二.json" : "损坏一.json";
    await page.setInputFiles(input, { name, mimeType: "application/json", buffer: Buffer.from("{") });
    const error = page.getByText(`「${name}」不是 JSON 文件，也不是课程包。`);
    await expect(error).toBeVisible();
    await release();
    await expect(error).toBeVisible();
    await expect(move(page)).toHaveText("平板支撑");
    await expect(page.locator("[data-packaged]")).toBeVisible();
  }
});

test("取消选择、切走再返回和编辑课件均取消旧读取", async ({ page }) => {
  await choose(page, second);
  await expect(move(page)).toHaveText("平板支撑");
  for (const cancel of [
    () => page.locator(input).dispatchEvent("cancel"),
    () => page.setInputFiles(input, []),
    async () => {
      await page.locator("[data-nav=settings]").click();
      await page.locator("[data-nav=today]").click();
    },
  ]) {
    const release = await delayFirst(page, () => choose(page, first));
    await cancel();
    await release();
    await expect(move(page)).toHaveText("平板支撑");
  }
  await openMore(page, "editor");
  const release = await delayFirst(page, () => choose(page, first, false, true));
  await page.locator(".item-head input[type=text]").first().fill("调整动作");
  await release();
  await expect(page.locator("[data-more=editor]")).toBeVisible();
  await page.locator("[data-nav=today]").click();
  await expect(move(page)).toHaveText("调整动作");
});

test("等待文件时改用样例或本机方案，迟到的文件不能抢回页面", async ({ page }) => {
  const sample = await delayFirst(page, () => choose(page, second));
  await page.getByRole("button", { name: "载入样例课程" }).click();
  await sample();
  await expect(page.getByRole("heading", { name: /样例节选/ })).toBeVisible();
  await openMore(page, "library");
  await page.getByRole("button", { name: "保存到本机" }).click();
  const library = await delayFirst(page, () => choose(page, second, false, true));
  await page.locator(".scheme").getByRole("button", { name: "载入" }).click();
  await library();
  await expect(page.getByRole("heading", { name: /样例节选/ })).toBeVisible();
});

test("开始跟练后及处理完记录后，都不能补载先前选择的课", async ({ page }) => {
  await choose(page, second);
  await expect(move(page)).toHaveText("平板支撑");
  for (const late of [false, true]) {
    const release = await delayFirst(page, () => choose(page, first, true));
    await startLive(page);
    if (!late) await release();
    await endLive(page);
    await discardRecord(page);
    if (late) await release();
    await expect(move(page)).toHaveText("平板支撑");
    await expect(page.locator("[data-packaged]")).toHaveCount(0);
  }
});

test("长者开练核对和取消核对都优先于先前选中的文件", async ({ page }) => {
  await choose(page, { ...first, age: "a65", source: { ...first.source, product: "65岁以上-椅子辅助版" },
    coaching: { seniorGuide: { soloAllowed: false } } });
  await expect(move(page)).toHaveText("徒手深蹲");
  const check = page.getByRole("dialog", { name: "本次跟练核对" });
  for (const afterCancel of [false, true]) {
    const release = await delayFirst(page, () => choose(page, second));
    await page.locator("[data-start]").click();
    await expect(check).toBeVisible();
    if (!afterCancel) await release();
    await check.getByRole("button", { name: "取消" }).click();
    if (afterCancel) await release();
    await expect(check).toHaveCount(0);
    await expect(move(page)).toHaveText("徒手深蹲");
  }
});

const invalidFile = (page: Page, name: string, text: string) =>
  page.setInputFiles(input, { name, mimeType: "application/json", buffer: Buffer.from(text) });

test("拒收文件的错误单独显示，现用课程和自己的警告留在原处", async ({ page }) => {
  const current = structuredClone(second);
  Object.assign(current.blocks[0].items[0], { manualTest: "样例扩展" });
  await choose(page, current, true);
  await expect(page.getByText(/已载入：第二节/)).toBeVisible();
  await invalidFile(page, "wrong.json", "{}");
  const error = page.locator("[data-file-error]");
  await expect(error).toContainText("wrong.json");
  await expect(error).toContainText("没有换课，仍保留「第二节」");
  await expect(error.locator(".issue.error").first()).toContainText("schema");
  await expect(page.getByText(/已载入：第二节/)).toHaveCount(0);
  await expect(move(page)).toHaveText("平板支撑");
  await expect(page.locator(".issue.warning").filter({ hasText: "manualTest" })).toBeVisible();
  await expect(page.locator("[data-packaged]")).toBeVisible();
  await expect(page).toHaveTitle("养夏 · 第二节");
  await openMore(page, "editor");
  await expect(page.locator(".issue.error")).toHaveCount(0);
  await expect(page.locator(".issue.warning").filter({ hasText: "manualTest" })).toBeVisible();
  await expect(page.locator(".item-head input[type=text]").first()).toHaveValue("平板支撑");
});

test("空白页连续选中不同的坏文件时只显示最新一次错误", async ({ page }) => {
  await invalidFile(page, "bad1.json", "{}");
  const error = page.locator("[data-file-error]");
  await expect(error.locator(".issue.error").first()).toContainText("schema");
  await invalidFile(page, "bad2.json", "{");
  await expect(error).toContainText("「bad2.json」不是 JSON 文件");
  await expect(error).toContainText("未载入课程");
  await expect(page.locator(".issue.error")).toHaveCount(0);
  await expect(page.getByText(/bad1.json/)).toHaveCount(0);
  await expect(page.locator("[data-start]")).toHaveCount(0);
  await choose(page, first);
  await expect(move(page)).toHaveText("徒手深蹲");
  await expect(error).toHaveCount(0);
});

test("在设置和编辑页拖入坏课当页显示失败，保留当前页和已改的动作", async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 700 });
  await choose(page, first);
  await expect(move(page)).toHaveText("徒手深蹲");
  await page.locator("[data-nav=settings]").click();
  await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
  await choose(page, { ...second, id: "x" }, false, true);
  const error = page.locator("[data-file-error]");
  await expect(error.locator(".status-line")).toBeInViewport({ ratio: 1 });
  await expect(error).toContainText("没有换课");
  await expect(page.locator("[data-nav=settings]")).toHaveAttribute("aria-current", "page");
  await openMore(page, "editor");
  await expect(error).toHaveCount(0);
  const name = page.locator(".item-head input[type=text]").first();
  await name.fill("已改的动作");
  await choose(page, { ...second, id: "x" }, true, true);
  await expect(error).toContainText("今天.html");
  await expect(page.locator("[data-more=editor] .issue.error")).toHaveCount(0);
  await expect(name).toHaveValue("已改的动作");
  await page.locator("[data-nav=today]").click();
  await expect(move(page)).toHaveText("已改的动作");
  await expect(error).toHaveCount(0);
  await expect(page.locator("[data-packaged]")).toHaveCount(0);
});
