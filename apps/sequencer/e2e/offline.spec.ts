import { expect, test, type Page } from "@playwright/test";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { playbackText, type Course } from "@yangxia/course-core";
import { APP, endLive, liveButton, loadCourse, openMore, startLive } from "./ui.ts";

const course: Course = {
  schema: "yangxia.course/1", id: "c_offline1", age: "a18", name: "离线测试",
  source: { product: "18-39岁-居家版", plan: "yangxia.plans/1", segment: 1, week: 1, day: "A", offlineId: "1".repeat(32) },
  blocks: [{ kind: "sets", items: [{ exercise: "squat", name: "测试动作", mode: "reps", sets: 2,
    reps: 3, tempo: { start: "down", down: 2, up: 1 }, rest: 30, quote: ["原文"] }] }],
};

async function download(page: Page, name: string) {
  const [file] = await Promise.all([page.waitForEvent("download"), page.getByRole("button", { name }).click()]);
  return JSON.parse(readFileSync((await file.path())!, "utf8"));
}

test("调整标记随本机方案和 JSON 往返，记录摘要按开播课程核对，播放偏好不算手改", async ({ page }) => {
  await page.goto(APP);
  await loadCourse(page, course, course.name);
  await openMore(page, "editor");
  await page.locator('.item-head input[type="text"]').first().fill("调整动作");
  await page.locator('[data-nav="today"]').click();
  await openMore(page, "library");
  await page.getByRole("button", { name: "保存到本机" }).click();
  const saved = await download(page, "导出课程 JSON");
  expect(saved.edited).toBe(true);
  await page.reload();
  await openMore(page, "library");
  await page.locator(".scheme").getByRole("button", { name: "载入" }).click();
  await expect(page.getByText(/已手动修改.*不作加量依据/)).toBeVisible();
  await loadCourse(page, course);
  await loadCourse(page, saved);
  await expect(page.getByText(/已手动修改.*不作加量依据/)).toBeVisible();
  await startLive(page);
  await endLive(page);
  const rec = await download(page, "保存练习记录");
  expect(rec.edited).toBe(true);
  expect(rec.course.playbackHash).toBe(createHash("sha256").update(playbackText(saved)).digest("hex"));
  await loadCourse(page, { ...course, presentation: saved.presentation });
  await startLive(page);
  await endLive(page);
  const original = await download(page, "保存练习记录");
  expect(original.edited).toBeUndefined();
  expect(original.course.playbackHash).toBe(createHash("sha256").update(playbackText(course)).digest("hex"));
});

test("按本部分展示另做项目的先后和用量，导出媒体提醒另做", async ({ page }) => {
  await page.goto(APP);
  await loadCourse(page, { ...course, coaching: { part: { n: 1, of: 2 } }, offlineFollow: [
    { at: 0, name: "有氧", reason: "播放开始前 · 本周只做稳态" },
    { at: 1, name: "手动项", reason: "在「下一项」前暂停 · 照本次用量" },
    { at: 2, name: "整理", reason: "本部分播放结束后 · 照原文做" },
  ] }, course.name);
  await expect(page.getByText("第 1 / 2 部分")).toBeVisible();
  const card = page.locator("[data-follow]");
  expect(await card.innerText()).toMatch(/播放开始前[\s\S]*稳态[\s\S]*前暂停[\s\S]*本次用量[\s\S]*播放结束后/);
  await openMore(page, "export");
  await expect(page.getByText(/导出的媒体不含另做项目/)).toBeVisible();
});

test("老年旧课禁播，新课独练逐项核对，暂停重核，不能导出媒体", async ({ page }) => {
  const senior: Course = { ...course, age: "a65", source: { ...course.source, product: "65岁以上-椅子辅助版" } };
  await page.goto(APP);
  await loadCourse(page, senior);
  await expect(page.getByText(/最新档案重新导出/)).toBeVisible();
  const c = { ...senior, offlineFamilyRequired: false, coaching: { seniorGuide: { soloAllowed: true } } };
  await loadCourse(page, { ...c, blocks: [{ kind: "sets", items: [{ ...course.blocks[0].items[0], exercise: "a65-01-sit-to-stand" }] }] });
  await expect(page.getByText(/最新档案重新导出/)).toBeVisible();
  await loadCourse(page, c, c.name);
  await expect(page.locator("[data-open-export]")).toHaveCount(0);
  await openMore(page, "export");
  await expect(page.getByText(/音频、视频和字幕无法核对/)).toBeVisible();
  await expect(page.locator("[data-export]")).toHaveCount(0);
  await page.locator('[data-nav="today"]').click();
  await page.locator("[data-start]").click();
  // 播放器也使用 dialog。这里只等待陪护核对窗口关闭，播放器仍须保留。
  const modal = page.getByRole("dialog", { name: "本次跟练核对" });
  await modal.getByRole("checkbox").check();
  await modal.getByLabel("我选择本次独练").check();
  const go = modal.getByRole("button", { name: "确认并开始" });
  for (const box of (await modal.getByRole("checkbox").all()).slice(1)) {
    await expect(go).toBeDisabled();
    await box.check();
  }
  await go.click();
  await liveButton(page, "[data-pause]").click();
  await liveButton(page, "[data-resume]").click();
  await expect(modal.getByRole("checkbox")).not.toBeChecked();
  await page.keyboard.press("Escape");
  await expect(liveButton(page, "[data-resume]")).toBeVisible();
  await liveButton(page, "[data-resume]").click();
  await modal.getByRole("checkbox").check();
  await modal.getByLabel(/其他人会全程陪护/).check();
  await modal.getByRole("button", { name: "继续跟练" }).click();
  await liveButton(page, "[data-pause]").click();
  await liveButton(page, "[data-resume]").click();
  await modal.getByRole("checkbox").check();
  await expect(modal.getByLabel("我选择本次独练")).toHaveCount(0);
  await modal.getByLabel(/家人已在旁边/).check();
  // 已提交更严格的陪护，浏览器还没完成音频恢复就退到后台。迟到回调不能开播或放宽选择。
  await page.evaluate(() => {
    const resume = AudioContext.prototype.resume;
    const released = new Promise<void>(resolve => window.addEventListener("finish-resume", () => resolve(), { once: true }));
    AudioContext.prototype.resume = async function () {
      await resume.call(this);
      await released;
    };
  });
  await modal.getByRole("button", { name: "继续跟练" }).click();
  await expect(modal).toHaveCount(0);
  await expect(page.locator("[data-live]")).toBeVisible();
  await page.evaluate(() => {
    window.dispatchEvent(new Event("pagehide"));
    window.dispatchEvent(new Event("finish-resume"));
  });
  await liveButton(page, "[data-resume]").click();
  await modal.getByRole("checkbox").check();
  await expect(modal.getByRole("radio")).toHaveCount(1);
  await expect(modal.getByLabel(/家人已在旁边/)).toBeVisible();
  await page.keyboard.press("Escape");
  await endLive(page);
});

const seated: Course = { ...course, age: "a65", source: { ...course.source, product: "65岁以上-椅子辅助版" },
    coaching: { seniorGuide: { soloAllowed: false }, manualStand: { exercise: "a65-01-sit-to-stand", name: "坐站起",
      sets: 2, reps: 5, rest: 30, down: 3, cues: { how: "按原文", points: "要点", errors: "错误", force: "发力", breath: "自然换气" }, quote: ["原文"] } } };

async function openManual(page: Page) {
  await page.locator("[data-start]").click();
  const modal = page.getByRole("dialog");
  await modal.getByRole("checkbox").check();
  await expect(modal.getByRole("radio")).toHaveCount(1);
  await modal.getByRole("radio").check();
  await modal.getByRole("button", { name: /开始本次练习/ }).click();
  return modal;
}

test("未开始可以取消，手动阶段结束可记录不适，自动项不计组", async ({ page }) => {
  await page.goto(APP);
  await loadCourse(page, seated, seated.name);
  await page.locator("[data-start]").click();
  await expect(page.getByRole("dialog")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(page.locator("[data-done]")).toHaveCount(0);
  const modal = await openManual(page);
  await modal.getByRole("button", { name: "改用逐组确认" }).click();
  await modal.getByRole("button", { name: "已坐稳，确认一组" }).click();
  await expect(modal.getByRole("status")).toContainText("1 / 2");
  await modal.getByRole("button", { name: "结束并记录" }).click();
  await expect(page.locator("[data-item]")).toHaveCount(0);
  await page.locator('[data-symptom="dizzy"]').click();
  const record = await download(page, "保存练习记录");
  expect(record.symptoms.dizzy).toBe(true);
  expect(record.items).toEqual([{exercise:"squat", setsPlanned:2, setsDone:0, skipped:true}]);
  expect(record.course.playbackHash).toBe(createHash("sha256").update(playbackText(seated)).digest("hex"));
  await page.locator("[data-start]").click();
  await expect(modal.getByRole("checkbox")).not.toBeChecked();
  await expect(page.locator("[data-live]")).toHaveCount(0);
  await modal.getByRole("button", { name: "取消" }).click();
});

test("呼吸练习中切后台保留总结，正常播放沿用进入手动阶段的时间", async ({ page }) => {
  const training = { ...seated, coaching: { ...seated.coaching, training: true,
    breathing: { text: "呼吸练习原文", posture: "坐稳", inhale: 1, exhale: 1, count: 1,
      reminders: [{ id: "practice", text: "练习提醒" }] },
    explain: { charsPerSecond: 4, reminders: [{ id: "before", at: "start", text: "讲解前提醒" },
      { id: "after", at: "end", text: "讲解后提醒" }] } } };
  await page.goto(APP);
  await loadCourse(page, training, seated.name);
  await openManual(page);
  await page.evaluate(() => {
    Object.defineProperty(document, "hidden", { value: true, configurable: true });
    document.dispatchEvent(new Event("visibilitychange"));
    Object.defineProperty(document, "hidden", { value: false, configurable: true });
  });
  await expect(page.getByText(/手动练习时页面离开前台/)).toBeVisible();
  await page.getByRole("button", { name: "不记录" }).click();
  const begin = "2026-12-04T02:05:00.000Z";
  await page.clock.setFixedTime(new Date(begin));
  const modal = await openManual(page);
  await expect(modal).toContainText("练习提醒");
  await expect(modal.getByText("改用逐组确认")).toHaveCount(0);
  await modal.getByRole("button", { name: "跟提示练习" }).click();
  await expect(modal.getByRole("status")).toContainText("引导已结束");
  await modal.getByRole("button", { name: "已完成呼吸练习，查看讲解" }).click();
  expect(await modal.innerText()).toMatch(/讲解前提醒[\s\S]*自然换气[\s\S]*讲解后提醒/);
  await page.clock.setFixedTime(new Date("2026-12-04T02:10:00.000Z"));
  await modal.getByRole("button", { name: "已坐稳，开始后续播放" }).click();
  await expect(page.locator("[data-live]")).toBeVisible();
  await endLive(page);
  expect((await download(page, "保存练习记录")).startedAt).toBe(begin);
});

test("手动阶段跨日终止，原日时间和不适仍可保存", async ({ page }) => {
  const begin = "2026-12-04T02:05:00.000Z";
  await page.clock.setFixedTime(new Date(begin));
  await page.goto(APP);
  await loadCourse(page, seated, seated.name);
  await openManual(page);
  await page.clock.setFixedTime(new Date("2026-12-05T02:05:00.000Z"));
  await expect(page.getByText(/设备日期已变/)).toBeVisible();
  await expect(page.locator("[data-live]")).toHaveCount(0);
  await page.locator('[data-symptom="pain"]').click();
  const record = await download(page, "保存练习记录");
  expect(record.startedAt).toBe(begin);
  expect(record.symptoms.pain).toBe(true);
  expect(record.items[0].setsDone).toBe(0);
});

test("手动之后音频启动失败也能结束并记录", async ({ page }) => {
  await page.goto(APP);
  await loadCourse(page, seated, seated.name);
  const modal = await openManual(page);
  await page.evaluate(() => {
    Object.defineProperty(window, "AudioContext", { value: class { constructor() { throw new Error("没有音频设备"); } } });
  });
  await modal.getByRole("button", { name: "已坐稳，开始后续播放" }).click();
  await expect(page.getByText(/播放未能启动/)).toBeVisible();
  await page.locator('[data-symptom="chest"]').click();
  const record = await download(page, "保存练习记录");
  expect(record.symptoms.chest).toBe(true);
  expect(record.items[0].skipped).toBe(true);
});

test("要求家人或旧课没有陪护标记时只能选家人", async ({ page }) => {
  await page.goto(APP);
  for (const flag of [true, undefined]) {
    const c: Course = { ...seated, offlineFamilyRequired: flag, coaching: { seniorGuide: { soloAllowed: true } } };
    await loadCourse(page, c, c.name);
    await page.locator("[data-start]").click();
    const modal = page.getByRole("dialog");
    await modal.getByRole("checkbox").check();
    await expect(modal.getByRole("radio")).toHaveCount(1);
    await expect(modal.getByLabel(/家人已在旁边/)).toBeVisible();
    await modal.getByRole("button", { name: "取消" }).click();
  }
});

test("平衡只在最后一部分完成后核对，不能放松，离开或跨日收起仍能保存不适", async ({ page }) => {
  const begin = "2026-12-04T02:05:00.000Z";
  await page.clock.setFixedTime(new Date(begin));
  await page.goto(APP);
  const part = (n: number): Course => ({
    ...seated, offlineFamilyRequired: false,
    blocks: [{ kind: "sets", items: [{ ...course.blocks[0].items[0], sets: 1, reps: 1 }] }],
    coaching: { part: { n, of: 2 }, seniorGuide: { soloAllowed: true, balance: ["本次平衡扶法原文"] } },
  });
  const prompt = page.getByRole("button", { name: "平衡练习前核对" });
  const text = page.getByText("本次平衡扶法原文");
  const modal = page.getByRole("dialog");
  for (const n of [1, 2]) {
    const c = part(n);
    await loadCourse(page, c, c.name);
    await expect(text).toHaveCount(0);
    await page.locator("[data-start]").click();
    await modal.getByRole("checkbox").check();
    await modal.getByLabel(/其他人会全程陪护/).check();
    await modal.getByRole("button", { name: "确认并开始" }).click();
    await expect(page.locator("[data-done]")).toBeVisible({ timeout: 30_000 });
    await expect(text).toHaveCount(0);
    if (n === 1) await expect(prompt).toHaveCount(0);
  }
  await prompt.click();
  await modal.getByRole("checkbox").check();
  await expect(modal.getByLabel("我选择本次独练")).toHaveCount(0);
  await modal.getByLabel(/家人已在旁边/).check();
  await modal.getByRole("button", { name: "查看平衡练习" }).click();
  await expect(text).toBeVisible();
  await page.evaluate(() => window.dispatchEvent(new Event("pagehide")));
  await expect(text).toHaveCount(0);
  await page.locator('[data-nav="settings"]').click();
  await page.locator('[data-nav="today"]').click();
  await prompt.click();
  await modal.getByRole("checkbox").check();
  await expect(modal.getByRole("radio")).toHaveCount(1);
  await modal.getByLabel(/家人已在旁边/).check();
  await modal.getByRole("button", { name: "查看平衡练习" }).click();
  await expect(text).toBeVisible();
  await page.clock.setFixedTime(new Date("2026-12-05T02:05:00.000Z"));
  await expect(text).toHaveCount(0);
  await expect(prompt).toHaveCount(0);
  await page.locator('[data-symptom="dizzy"]').click();
  const record = await download(page, "保存练习记录");
  expect(record.startedAt).toBe(begin);
  expect(record.symptoms.dizzy).toBe(true);
});
