import { expect, test, type Page } from "@playwright/test";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { playbackText, type Course } from "@yangxia/course-core";
import { APP, discardRecord, endLive, finishRecord, liveButton, loadCourse, openMore, startLive } from "./ui.ts";

const course: Course = {
  schema: "yangxia.course/1", id: "c_offline1", age: "a18", name: "离线测试",
  source: { product: "18-39岁-居家版", plan: "yangxia.plans/1", segment: 1, week: 1, day: "A", offlineId: "1".repeat(32) },
  blocks: [{ kind: "sets", items: [{ exercise: "squat", name: "测试动作", mode: "reps", sets: 2,
    reps: 3, tempo: { start: "down", down: 2, up: 1 }, rest: 30, quote: ["原文"] }] }],
};

async function download(page: Page, name: string) {
  const [file] = await Promise.all([page.waitForEvent("download", { timeout: 10_000 }), page.getByRole("button", { name, exact: true }).click()]);
  return JSON.parse(readFileSync((await file.path())!, "utf8"));
}

test("调整标记随本机方案和 JSON 往返，记录摘要按开播课程核对，播放偏好不算手改", async ({ page }) => {
  await page.goto(APP);
  await loadCourse(page, course, "腿臀训练");
  await openMore(page, "editor");
  await expect(page.getByText("手动编辑可能改变原课内容。")).toBeVisible();
  await page.locator('.item-head input[type="text"]').first().fill("调整动作");
  await expect(page.getByText("手动编辑可能改变原课内容。")).toHaveCount(0);
  await expect(page.getByText(/已手动修改.*不作加量依据/)).toBeVisible();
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
  const rec = await download(page, "下载练习记录");
  expect(rec.edited).toBe(true);
  expect(rec.course.playbackHash).toBe(createHash("sha256").update(playbackText(saved)).digest("hex"));
  await finishRecord(page);
  await loadCourse(page, { ...course, presentation: saved.presentation });
  await startLive(page);
  await endLive(page);
  const original = await download(page, "下载练习记录");
  expect(original.edited).toBeUndefined();
  expect(original.course.playbackHash).toBe(createHash("sha256").update(playbackText(course)).digest("hex"));
});

test("按本部分展示另做项目的先后和用量，导出媒体提醒另做", async ({ page }) => {
  await page.goto(APP);
  await loadCourse(page, { ...course, coaching: { part: { n: 1, of: 2 } }, offlineFollow: [
    { at: 0, name: "有氧", reason: "播放开始前 · 本周只做稳态" },
    { at: 1, name: "手动项", reason: "在「下一项」前暂停 · 照本次用量" },
    { at: 2, name: "整理", reason: "本部分播放结束后 · 照原文做" },
  ] }, "腿臀训练");
  await expect(page.locator("[data-course-details]")).toContainText("第 1 部分，共 2 部分");
  const card = page.locator("[data-follow]");
  expect(await card.innerText()).toMatch(/播放开始前[\s\S]*稳态[\s\S]*前暂停[\s\S]*本次用量[\s\S]*播放结束后/);
  await openMore(page, "export");
  await expect(page.locator("[data-media-scope]")).toHaveCount(1);
  await expect(page.locator("[data-media-scope]")).toContainText("只含本部分自动跟练");
  await expect(page.locator("[data-media-scope]")).toContainText("今天 → 照成品另做");
});

test("分享取消不下载，下载异常不清空，重试成功只报已发起", async ({ page }) => {
  await page.goto(APP);
  await loadCourse(page, course, "腿臀训练");
  await startLive(page);
  await endLive(page);
  const form = page.locator("[data-done]");
  await form.locator("textarea").fill("合成记录");
  let downloads = 0;
  page.on("download", () => { downloads++; });
  await page.evaluate(() => {
    Object.defineProperty(navigator, "canShare", { value: () => true, configurable: true });
    Object.defineProperty(navigator, "share", { value: async () => { throw new DOMException("取消", "AbortError"); }, configurable: true });
    const click = HTMLAnchorElement.prototype.click;
    HTMLAnchorElement.prototype.click = function () {
      HTMLAnchorElement.prototype.click = click;
      throw new Error("下载不可用");
    };
  });
  await form.locator("[data-share-record]").click();
  await expect(form.getByRole("status")).toContainText("已取消分享");
  await form.locator("[data-save-record]").click();
  await expect(form.getByRole("status")).toContainText("填写内容已保留。请重试");
  await expect(form.locator("textarea")).toHaveValue("合成记录");
  expect(downloads).toBe(0);
  const rec = await download(page, "下载练习记录");
  expect(rec.note).toBe("合成记录");
  await expect(page.getByText(/已发起下载。请在浏览器下载记录中核对/)).toBeVisible();
  expect(downloads).toBe(1);
});

test("系统分享等待期间不重复提交，切页后失败不再自动下载", async ({ page }) => {
  await page.goto(APP);
  await loadCourse(page, course, "腿臀训练");
  await startLive(page);
  await endLive(page);
  let downloads = 0;
  page.on("download", () => { downloads++; });
  await page.evaluate(() => {
    Object.defineProperty(navigator, "canShare", { value: () => true });
    Object.defineProperty(navigator, "share", { value: () => new Promise<void>((_, reject) => {
      window.addEventListener("fail-share", () => reject(new Error("已失效")), { once: true });
    }) });
  });
  await page.locator("[data-share-record]").click();
  await expect(page.locator("[data-save-record]")).toBeDisabled();
  await expect(page.locator("[data-share-record]")).toBeDisabled();
  await page.locator('[data-nav="settings"]').click();
  await expect(page.locator("[data-done]")).toHaveCount(0);
  await page.locator('[data-nav="today"]').click();
  await expect(page.locator("[data-save-record]")).toBeDisabled();
  await expect(page.locator("[data-share-record]")).toBeDisabled();
  await page.locator('[data-nav="settings"]').click();
  await page.evaluate(() => window.dispatchEvent(new Event("fail-share")));
  await page.locator('[data-nav="today"]').click();
  await expect(page.locator("[data-save-record]")).toBeEnabled();
  expect(downloads).toBe(0);
});

for (const share of [false, true]) {
  test(`${share ? "分享转下载" : "直接下载"}取消后可原样重试，连点只发起一次`, async ({ page }) => {
    await page.setViewportSize({ width: 406, height: 707 });
    await page.goto(APP);
    await loadCourse(page, course, "腿臀训练");
    await startLive(page);
    await endLive(page);
    const form = page.locator("[data-done]");
    await form.locator("textarea").fill("合成待核对记录");
    await form.locator('[data-symptom="pain"]').click();
    // 浏览器在选择下载位置时取消，网页端的 a.click() 仍正常返回。
    const requests = await page.evaluateHandle(() => {
      const counter = { attempts: 0 };
      Object.defineProperty(navigator, "canShare", { value: () => false });
      const cancel = (e: MouseEvent) => {
        if (e.target instanceof HTMLAnchorElement && e.target.download.endsWith(".json")) {
          e.preventDefault();
          counter.attempts++;
        }
      };
      document.addEventListener("click", cancel, true);
      window.addEventListener("allow-retry", () => document.removeEventListener("click", cancel, true), { once: true });
      return counter;
    });
    await form.locator(share ? "[data-share-record]" : "[data-save-record]").dblclick();
    await expect(form.getByRole("status")).toContainText(share ? "无法直接分享，已改为下载" : "已发起下载");
    expect(await requests.evaluate(r => r.attempts)).toBe(1);
    await page.locator('[data-nav="settings"]').click();
    await page.locator('[data-nav="today"]').click();
    await expect(form.locator("textarea")).toHaveValue("合成待核对记录");
    await expect(form.locator('[data-symptom="pain"]')).toHaveAttribute("aria-pressed", "true");
    await expect(form.getByRole("button", { name: "已核对，返回今天" })).toBeVisible();
    expect(await requests.evaluate(r => r.attempts)).toBe(1);
    await page.evaluate(() => window.dispatchEvent(new Event("allow-retry")));
    const record = await download(page, "重新下载");
    expect(record.note).toBe("合成待核对记录");
    expect(record.symptoms.pain).toBe(true);
    expect(record.course.id).toBe(course.id);
    await finishRecord(page);
  });
}

test("分享后仍可修改，旧回执不能用于新内容", async ({ page }) => {
  await page.goto(APP);
  await loadCourse(page, course, "腿臀训练");
  await startLive(page);
  await endLive(page);
  const form = page.locator("[data-done]");
  const checked = form.getByRole("button", { name: "已核对，返回今天" });
  await form.locator("textarea").fill("首次分享");
  await page.evaluate(() => {
    Object.defineProperty(navigator, "canShare", { value: () => true });
    Object.defineProperty(navigator, "share", { value: async () => undefined });
  });
  await form.locator("[data-share-record]").click();
  await expect(form.getByRole("status")).toContainText("已交给系统分享");
  await expect(checked).toBeVisible();
  await form.locator("textarea").fill("分享后");
  await form.locator("textarea").press("End");
  await page.keyboard.insertText("修");
  await page.keyboard.insertText("改");
  await expect(form.getByRole("status")).toContainText("请重新下载或分享最新记录");
  await expect(checked).toHaveCount(0);
  await expect(form.getByText(/已交给系统分享/)).toHaveCount(0);
  const updated = await download(page, "下载练习记录");
  expect(updated.note).toBe("分享后修改");
  await finishRecord(page);
});

test("误点不记录、切换课程和取消刷新都能回到原记录，明确放弃才可换课", async ({ page }) => {
  await page.goto(APP);
  const another = { ...course, id: "c_other1", name: "备选样例", source: { ...course.source, day: "B" } };
  await loadCourse(page, another, "胸肩与核心");
  await openMore(page, "library");
  await page.getByRole("button", { name: "保存到本机" }).click();
  await loadCourse(page, course, "腿臀训练");
  await startLive(page);
  await endLive(page);
  const form = page.locator("[data-done]");
  const note = form.locator("textarea");
  const draft = "保留本次合成备注";
  await note.fill(draft);
  await form.locator('[data-symptom="dizzy"]').click();
  await form.getByRole("button", { name: "不记录", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "放弃本次练习记录？" });
  await dialog.getByRole("button", { name: "继续填写" }).click();
  await expect(note).toHaveValue(draft);
  await openMore(page, "library");
  const load = page.locator(".scheme").getByRole("button", { name: "载入" });
  await load.click();
  await expect(page.getByText("请先处理本次练习记录，再载入其他课程。")).toBeVisible();
  await expect(note).toHaveValue(draft);
  const leaving = page.waitForEvent("dialog", { timeout: 5000 });
  await page.evaluate(() => { setTimeout(() => location.reload(), 0); });
  const confirmation = await leaving;
  await confirmation.dismiss();
  expect(confirmation.type()).toBe("beforeunload");
  await expect(note).toHaveValue(draft);
  await expect(form.locator('[data-symptom="dizzy"]')).toHaveAttribute("aria-pressed", "true");
  expect(await page.evaluate(() => JSON.stringify([localStorage, sessionStorage]))).not.toContain(draft);
  await discardRecord(page);
  await expect(page.getByRole("heading", { name: "腿臀训练" })).toBeVisible();
  await openMore(page, "library");
  await load.click();
  await expect(page.getByRole("heading", { name: "胸肩与核心" })).toBeVisible();
});

test("换课文件在跟练结束后才读完，也不能替换待处理记录", async ({ page }) => {
  await page.goto(APP);
  await loadCourse(page, course, "腿臀训练");
  await page.evaluate(() => {
    const read = File.prototype.text;
    File.prototype.text = async function () {
      await new Promise<void>(resolve => window.addEventListener("finish-read", () => resolve(), { once: true }));
      return read.call(this);
    };
  });
  const next = { ...course, id: "c_other2", source: { ...course.source, day: "B" } };
  await page.setInputFiles('input[data-input="course"]', {
    name: "next.json", mimeType: "application/json", buffer: Buffer.from(JSON.stringify(next)),
  });
  await startLive(page);
  await endLive(page);
  await page.locator("[data-done] textarea").fill("第一节记录");
  await page.evaluate(() => window.dispatchEvent(new Event("finish-read")));
  await expect(page.getByText("请先处理本次练习记录，再载入其他课程。")).toBeVisible();
  const record = await download(page, "下载练习记录");
  expect(record.note).toBe("第一节记录");
  expect(record.course.id).toBe(course.id);
  await finishRecord(page);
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

test("断网无中文语音，长者核对、手动卡与练后保留求助和现场保护", async ({ page }) => {
  await page.context().setOffline(true);
  await page.addInitScript(() => Object.defineProperty(window, "SpeechSynthesisUtterance", { value: undefined }));
  await page.setViewportSize({ width: 360, height: 800 });
  await page.goto(APP);
  await loadCourse(page, { ...seated, coaching: { ...seated.coaching, explain: { charsPerSecond: 4 } } }, seated.name);
  await expect(page.locator(".today [data-safety]")).toContainText(/120.*先扶稳/);
  const modal = await openManual(page);
  await expect(modal.getByText("本机朗读讲解")).toHaveCount(0);
  await expect(modal.getByText(/没有可用的本机中文语音/)).toBeVisible();
  await expect(modal.locator("[data-safety] strong")).toBeInViewport({ ratio: 1 });
  await expect(modal.locator("[data-safety]")).toContainText(/稳固座位再坐.*不喂食、不喂水.*不要自行起身/);
  await page.evaluate(() => window.dispatchEvent(new Event("pagehide")));
  const done = page.locator("[data-done]");
  await expect(done).toContainText("手动练习时页面离开前台");
  await expect(done.locator("[data-safety]")).toContainText("120");
  await done.locator('[data-symptom="dizzy"]').click();
  const alert = done.getByRole("alert");
  await expect(alert.locator("strong")).toBeInViewport({ ratio: 1 });
  await expect(alert).toContainText(/若现在.*120.*不能安全吞咽.*不喂食、不喂水.*跌倒后.*不要自行起身/);
  await expect(alert).toContainText(/有人晕倒.*立即呼救.*按本段的复盘和恢复要求核对/);
  await expect(alert).not.toContainText("下周先不加量");
  const record = await download(page, "下载练习记录");
  expect(record.symptoms).toEqual({ pain: false, chest: false, dizzy: true });
});

test("长者关人声时，窄屏和横屏的计时环、动作、急救短句和暂停均可见", async ({ page }) => {
  await page.goto(APP);
  const c = structuredClone(seated);
  delete c.coaching!.manualStand;
  c.blocks[0].items[0].figure = "squat";
  c.presentation = { sequencer: { music: "none", voiceBake: false } };
  await loadCourse(page, c, c.name);
  await page.locator("[data-start]").click();
  const modal = page.getByRole("dialog", { name: "本次跟练核对" });
  await expect(modal.locator("[data-safety]")).toContainText(/120.*别等吃糖/);
  await modal.getByRole("checkbox").check();
  await modal.getByRole("radio").check();
  await modal.getByRole("button", { name: "确认并开始" }).click();
  await liveButton(page, "[data-pause]").click();
  const live = page.locator("[data-live]");
  for (const [width, height, font] of [[320, 480, 16], [320, 480, 24], [640, 360, 16], [780, 300, 16], [360, 800, 24], [844, 390, 24]]) {
    await page.setViewportSize({ width, height });
    await page.evaluate(n => { document.documentElement.style.fontSize = n + "px"; }, font);
    for (const selector of [".ring", ".live-figure", "[data-safety]", ".live-foot", "[data-resume]"]) {
      await expect(liveButton(page, selector)).toBeInViewport({ ratio: 0.99 });
    }
    await expect(live.locator("[data-safety]")).toContainText(/120.*站着先扶稳/);
  }
  await liveButton(page, "[data-resume]").click();
  await expect(modal.getByRole("checkbox")).not.toBeChecked();
  await expect(modal.locator("[data-safety]")).toContainText("不要自行起身");
  await page.keyboard.press("Escape");
  await expect(liveButton(page, "[data-resume]")).toBeVisible();
  await endLive(page);
});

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
  const record = await download(page, "下载练习记录");
  expect(record.symptoms.dizzy).toBe(true);
  expect(record.items).toEqual([{exercise:"squat", setsPlanned:2, setsDone:0, skipped:true}]);
  expect(record.course.playbackHash).toBe(createHash("sha256").update(playbackText(seated)).digest("hex"));
  await finishRecord(page);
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
  await discardRecord(page);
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
  expect((await download(page, "下载练习记录")).startedAt).toBe(begin);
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
  const record = await download(page, "下载练习记录");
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
  const record = await download(page, "下载练习记录");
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
    if (n === 1) {
      await expect(prompt).toHaveCount(0);
      await expect(page.getByText(/按原安排打开下一部分/)).toBeVisible();
      await page.locator('[data-nav="settings"]').click();
      await page.clock.setFixedTime(new Date("2026-12-05T02:05:00.000Z"));
      await page.locator('[data-nav="today"]').click();
      await expect(page.getByText(/原课不再继续/)).toBeVisible();
      await expect(page.getByText(/按原安排打开下一部分/)).toHaveCount(0);
      await expect(page.locator("[data-save-record]")).toBeEnabled();
      await page.clock.setFixedTime(new Date(begin));
    }
  }
  await expect(page.getByText("喝了酒的当天不做平衡练习。", { exact: true })).toBeVisible();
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
  const record = await download(page, "下载练习记录");
  expect(record.startedAt).toBe(begin);
  expect(record.symptoms.dizzy).toBe(true);
});

test("迟到的分享成功只供原内容核对，再次分享取消不抹掉核对入口", async ({ page }) => {
  await page.goto(APP);
  await loadCourse(page, course, "腿臀训练");
  await startLive(page);
  await endLive(page);
  const form = page.locator("[data-done]");
  const calls = await page.evaluateHandle(() => {
    const state = { count: 0 };
    Object.defineProperty(navigator, "canShare", { value: () => true });
    Object.defineProperty(navigator, "share", { value: async () => {
      if (++state.count > 1) throw new DOMException("取消", "AbortError");
      await new Promise<void>(resolve => window.addEventListener("sent", () => resolve(), { once: true }));
    } });
    return state;
  });
  await form.locator("[data-share-record]").click();
  await page.locator('[data-nav="settings"]').click();
  await page.locator('[data-nav="today"]').click();
  await page.evaluate(() => window.dispatchEvent(new Event("sent")));
  await expect(form.getByRole("status")).toContainText("已交给系统分享");
  await expect(form.locator("[data-close-record]")).toBeVisible();
  await form.locator("[data-share-record]").dblclick();
  await expect(form.getByRole("status")).toContainText("已取消分享");
  expect(await calls.evaluate(state => state.count)).toBe(2);
  await finishRecord(page);
});

test("停止等待后迟到的分享失败不再下载，也不清空新输入", async ({ page }) => {
  await page.goto(APP);
  await loadCourse(page, course, "腿臀训练");
  await startLive(page);
  await endLive(page);
  const form = page.locator("[data-done]");
  await page.evaluate(() => {
    Object.defineProperty(navigator, "canShare", { value: () => true });
    Object.defineProperty(navigator, "share", { value: () => new Promise<void>((_, reject) => {
      window.addEventListener("late-failure", () => reject(new Error()), { once: true });
    }) });
    HTMLAnchorElement.prototype.click = () => { document.body.dataset.unwanted = "true"; };
  });
  await form.locator("[data-share-record]").click();
  await form.getByRole("button", { name: "停止等待" }).click();
  await form.locator("textarea").fill("保留输入");
  await page.evaluate(() => window.dispatchEvent(new Event("late-failure")));
  await expect(form.locator("textarea")).toHaveValue("保留输入");
  await expect(form.locator("[data-save-record]")).toBeEnabled();
  await expect(form.locator("[data-close-record]")).toHaveCount(0);
  expect(await page.locator("body").getAttribute("data-unwanted")).toBeNull();
});

test("成人第一部分播完后跨日，只核对原日记录，不再提示接着打开下一部分", async ({ page }) => {
  const begin = "2026-12-04T02:05:00.000Z";
  await page.clock.setFixedTime(new Date(begin));
  await page.goto(APP);
  const split: Course = {
    ...course, coaching: { part: { n: 1, of: 2 } },
    blocks: [{ kind: "sets", items: [{ ...course.blocks[0].items[0], sets: 1, reps: 1 }] }],
  };
  await loadCourse(page, split, "腿臀训练");
  await startLive(page);
  const next = page.getByText(/按原安排打开下一部分/);
  await expect(next).toBeVisible({ timeout: 30_000 });
  const form = page.locator("[data-done]");
  await form.locator("textarea").fill("原日合成记录");
  await page.locator('[data-nav="settings"]').click();
  await page.clock.setFixedTime(new Date("2026-12-05T02:05:00.000Z"));
  await page.locator('[data-nav="today"]').click();
  await expect(next).toHaveCount(0);
  await expect(form.getByText(/原训练日已过/)).toBeVisible();
  const record = await download(page, "下载练习记录");
  expect(record.startedAt).toBe(begin);
  expect(record.note).toBe("原日合成记录");
  await finishRecord(page);
});
