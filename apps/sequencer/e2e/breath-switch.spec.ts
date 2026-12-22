import { expect, test, type Download, type Page } from "@playwright/test";
import { buildTimeline, type Course } from "@yangxia/course-core";
import { readFileSync } from "node:fs";
import { APP, loadCourse, openMore, openSettings } from "./ui.ts";
import { timedCourse } from "./timed-course.ts";

const timed = (duration: number) => timedCourse({ duration });

// 首次 WebM 在编码能力检查时停住，此时尚未排音。其他情况在输出音轨时停住。
async function holdExport(page: Page, kind: string, fail = false, beforeAudio = false) {
  await openMore(page, "export");
  await page.evaluate(({ fail, beforeAudio }) => {
    const wait = async () => {
      await new Promise<void>(resolve => {
        window.addEventListener("release-export", () => resolve(), { once: true });
        document.body.dataset.exportHeld = "yes";
      });
      delete document.body.dataset.exportHeld;
      if (fail) throw Error("模拟导出失败");
    };
    if (beforeAudio) {
      const check = VideoEncoder.isConfigSupported;
      VideoEncoder.isConfigSupported = async config => {
        VideoEncoder.isConfigSupported = check;
        await wait();
        return check.call(VideoEncoder, config);
      };
      return;
    }
    const render = OfflineAudioContext.prototype.startRendering;
    OfflineAudioContext.prototype.startRendering = async function () {
      OfflineAudioContext.prototype.startRendering = render;
      await wait();
      return render.call(this);
    };
  }, { fail, beforeAudio });
  await page.locator(`[data-export="${kind}"]`).click();
  await expect(page.locator("body")).toHaveAttribute("data-export-held", "yes");
}

const release = (page: Page) => page.evaluate(() => window.dispatchEvent(new Event("release-export")));

async function currentCourse(page: Page, course: Course) {
  await expect(page.locator("[data-start]")).toBeEnabled();
  await expect(page.getByText("已载入：" + course.name)).toBeVisible();
}

async function checkFile(page: Page, download: Download, course: Course, voice: boolean) {
  const timeline = buildTimeline(course);
  const data = readFileSync((await download.path())!).toString("base64");
  const audio = await page.evaluate(async ({ data, first }) => {
    const bytes = Uint8Array.from(atob(data), c => c.charCodeAt(0));
    const buffer = await new OfflineAudioContext(2, 1, 48000).decodeAudioData(bytes.buffer);
    // 第一拍报总秒数，打点和方向音结束后只可能剩下人声。
    const word = buffer.getChannelData(0).subarray((first + 0.22) * buffer.sampleRate, (first + 0.5) * buffer.sampleRate);
    // 关闭人声的旧课，第 2 秒仍有吸气的第二个分音，此时普通子拍已结束。
    const tail = buffer.getChannelData(0).subarray((first + 2.051) * buffer.sampleRate, (first + 2.09) * buffer.sampleRate);
    return { duration: buffer.duration, voiced: word.some(v => Math.abs(v) > 0.01), inhale: tail.some(v => Math.abs(v) > 0.02) };
  }, { data, first: timeline.events[0].time });
  expect(Math.abs(audio.duration - timeline.totalDuration)).toBeLessThan(0.1);
  expect(audio.voiced).toBe(voice);
  if (!voice) expect(audio.inhale).toBe(true);
}

test("只改开关时，导出失败不会重新显示上一次成功", async ({ page }) => {
  await page.goto(APP);
  const course = timed(8);
  await loadCourse(page, course, course.name);
  await openMore(page, "export");
  await page.locator('[data-export="wav"]').click();
  const prior = page.getByText(/已发起 WAV 下载/);
  await expect(prior).toBeVisible();
  await holdExport(page, "wav", true);
  await openSettings(page);
  await page.locator('[data-setting="voiceBake"]').uncheck();
  await release(page);
  await openMore(page, "export");
  await expect(page.locator('[data-export="wav"]')).toBeEnabled();
  await expect(prior).toHaveCount(0);
  await expect(page.getByText(/按当时设置.*导出失败/)).toBeVisible();
});

for (const kind of ["wav", "webm"]) {
  test(kind + " 导出中开关人声并换课，旧文件和新页面各自保留原选择", async ({ page }) => {
    await page.goto(APP);
    const courses = [timed(10), timedCourse({ duration: 8, required: false }), timed(6)];
    await loadCourse(page, courses[0], courses[0].name);
    const voice = page.locator('input[data-setting="voiceBake"]');
    await openSettings(page);
    await voice.uncheck();
    for (const i of [0, 1]) {
      const before = courses[i], after = courses[i + 1];
      await holdExport(page, kind, false, kind === "webm" && i === 0);
      await openSettings(page);
      await voice.setChecked(i === 0);
      await loadCourse(page, after, after.name);
      await expect(page.locator("[data-start]")).toBeDisabled();
      const [dl] = await Promise.all([
        page.waitForEvent("download", { timeout: 60_000 }),
        release(page),
      ]);
      expect(dl.suggestedFilename()).toBe(`养夏_${before.name}.${kind}`);
      await checkFile(page, dl, before, i === 1);
      await currentCourse(page, after);
      await openSettings(page);
      await expect(voice).toBeChecked({ checked: i === 0 });
    }
  });

  test((kind === "wav" ? "WAV 失败" : "WebM 取消") + "后，迟到结果不覆盖新课提示", async ({ page }) => {
    const before = timed(10), after = timed(8);
    let downloads = 0;
    page.on("download", () => downloads++);
    await page.goto(APP);
    await loadCourse(page, before, before.name);
    await holdExport(page, kind, kind === "wav");
    if (kind === "webm") await page.getByRole("button", { name: "取消", exact: true }).click();
    await loadCourse(page, after, after.name);
    await expect(page.locator("[data-start]")).toBeDisabled();
    await release(page);
    await currentCourse(page, after);
    expect(downloads).toBe(0);
  });
}
