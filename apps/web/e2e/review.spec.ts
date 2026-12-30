import { api } from "./api.ts";
// 评估与复盘：周复盘有不适锁定、不能推周只能重来；个人进度不合规则的被拒、合规则的写入；
// 65 岁以上入门评估（坐站、家人在旁、医生同意、跌倒风险自查问卷和步态）照表单交，结论是人话；页面不出现命令行字样。
import { ASSESS_FORMAT, ACTIVITY_FORMAT, DECLARATION } from "@yangxia/course-core";
import { expect, test, type Page } from "@playwright/test";
import { startLiveTestServer } from "./server.ts";
import { createByApi } from "./wizard.ts";

const CLI = /npm run|档案\.json|course (export|assess|plan)|\{\}/;

async function intakeInput(page: Page, answers: Record<string, any>, extra: Record<string, any>) {
  const f = await api(page, "/api/intake/form", {...answers, conditions:undefined});
  const screening = Object.fromEntries((f.form.screening.items as string[]).map((x) => [x, "否"]));
  return { answers: { ...answers, screening }, startDate: "2026-11-02", timezone: "Asia/Shanghai", wake: "07:00", ...extra };
}

test("周复盘有不适锁定、个人进度照规则写；65 岁以上入门评估照表单交", async ({ page }) => {
  const srv = await startLiveTestServer();
  try {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(srv.baseUrl);
    await page.locator('input[name="setupCode"]').fill(srv.setupCode);
    await page.locator('input[name="password"]').fill("AdminPass123!");
    await page.locator('input[name="confirmPassword"]').fill("AdminPass123!");
    await page.getByRole("button", { name: "创建管理员并进入" }).click();
    await expect(page.getByRole("heading", { name: "尚未建立或选择档案" })).toBeVisible();

    // 准备：居家版一份（入门评估一起交）、发布 A 日、手机回传一条带头晕的记录
    const home = await intakeInput(page, { stage: "18–39 岁", venue: "home", product: "18-39岁-居家版", conditions: { 高血压: false } },
      { code: "复盘甲", birth: "1995-05", body: "不记", choices: ["table-row"] });
    const created = await createByApi(page, api, "/api/profiles/from-intake", {
      input: home,
      initialAssessment: { schema: "yangxia.assessment" + "/1", date: "2026-11-02", kind: "入门", base: 0, tests: [{ id: "pushup-test", level: 2, value: 8 }] },
    });
    const pub = await api(page, `/api/profiles/${created.id}/courses/publish`, { week: 1, day: "A" });
    const course = pub.envelope.course;
    await api(page, "/api/mobile/sessions", {
      profileId: created.id,
      session: {
        schema: "yangxia.session" + "/1", course: { id: course.id, name: course.name, source: course.source },
        startedAt: "2026-11-02T01:00:00.000Z", endedAt: "2026-11-02T01:20:00.000Z",
        items: [{ exercise: course.blocks[0].items[0].exercise, setsPlanned: 2, setsDone: 2, feel: "能做到下限，最后两下有点难" }],
        feeling: "正好", symptoms: { pain: false, dizzy: true, chest: false },
      },
    });

    // 这一周结束以后做复盘
    srv.setNow(new Date("2026-11-09T02:00:00.000Z"));
    await page.reload();
    await page.getByRole("button", { name: "评估与复盘" }).click();
    await expect(page.getByRole("heading", { name: "第 1 段第 1 周复盘" })).toBeVisible();
    await expect(page.locator(".rec.hurt")).toContainText("腿臀训练");
    await expect(page.locator(".rec.hurt")).not.toContainText("A 日");
    await expect(page.getByRole("alert")).toContainText("头晕");
    await expect(page.getByText("有 · 记录里写了，不能取消")).toBeVisible();
    // 侧栏照设计稿：这一周的计划（每周几练）、有氧、选了重来以后写从哪天开始
    const side = page.locator("aside.side");
    await expect(side.getByRole("heading", { name: "这一周的计划" })).toBeVisible();
    await expect(side).toContainText(/每周 \d+ 练/);
    await expect(side).toContainText(/有氧：这一周做/);
    await expect(page.getByLabel("这一周练了几次")).toHaveValue("1");
    await expect(page.getByRole("button", { name: /推到第 2 周/ })).toBeDisabled();
    // 习惯不填不能保存
    await page.getByRole("button", { name: /第 1 周重来一次/ }).click();
    await expect(side).toContainText("重来的这一周从 11-09 开始");
    await expect(page.getByRole("button", { name: "保存并重练第 1 周" })).toBeDisabled();
    await page.getByLabel(/散步：这一周达标几天/).fill("3");
    await page.getByLabel(/冥想：这一周达标几天/).fill("0");
    await expect(page.getByLabel("写给自己看的几句：这一周怎么样、下周注意什么")).toHaveValue("");
    await expect(page.getByRole("button", { name: "保存并重练第 1 周" })).toBeEnabled();
    // 已有 1 次普通练习时，再填 1 次最低可行，不能借它覆盖已回传的那一次。
    const minimum = page.getByLabel(/其中最低可行几次/);
    const total = page.locator("#rv-tr");
    await minimum.fill("1");
    await expect(total).toHaveValue("1");
    await expect(page.getByRole("button", { name: "保存并重练第 1 周" })).toBeDisabled();
    await expect(page.getByText(/总次数至少要填 2 次/)).toBeVisible();
    await page.getByRole("button", { name: "去第一项未填" }).click();
    await expect(total).toBeFocused();
    await total.fill("2");
    await expect(page.getByRole("button", { name: "保存并重练第 1 周" })).toBeEnabled();
    await minimum.fill("0");
    await total.fill("1");
    await expect(page.getByRole("button", { name: "保存并重练第 1 周" })).toBeEnabled();
    // 先保存再推进，原文和自填次数必须保留。调低时先展示前后值，再另行确认。
    const note = page.locator("#rv-md");
    const text = DECLARATION + "\n\n本周按实际记录核对";
    await note.fill("> " + DECLARATION + "\n本周按实际记录核对");
    await expect(page.getByRole("alert").filter({ hasText: "第 1 行" })).toBeVisible();
    await expect(page.getByRole("button", { name: "保存并重练第 1 周" })).toBeDisabled();
    await note.fill(DECLARATION + "\n" + text);
    await page.getByText("预览保存内容", { exact: true }).click();
    expect(await page.locator("details pre").filter({ hasText: "本周按实际记录核对" }).textContent()).toBe(text);
    await page.getByLabel("这一周练了几次").fill("2");
    await page.getByRole("button", { name: /暂不安排下一周/ }).click();
    const endpoint = "**/api/profiles/*/reviews";
    await page.route(endpoint, route => route.fulfill({json:{ok:false, preview:{unresolved:[]}}}), {times:1});
    await page.getByRole("button", { name: "只保存本周复盘" }).click();
    await expect(page.getByText(/还不能确认复盘是否已保存/)).toBeVisible();
    await expect(page.getByRole("button", { name: "只保存本周复盘" })).toBeDisabled();
    await expect(note).toHaveValue(DECLARATION + "\n" + text);
    await page.getByRole("button", {name: "重新核对原周"}).click();
    await expect(note).toHaveValue(DECLARATION + "\n" + text);
    await page.getByRole("button", { name: "只保存本周复盘" }).click();
    await expect(page.getByText(/已回填第 1 版/)).toBeVisible();
    await expect(note).toHaveValue(text);
    await expect(page.getByText("预览保存内容", { exact: true })).toHaveCount(0);
    await expect(page.getByLabel(/散步：这一周达标几天/)).toHaveValue("3");
    await expect(page.getByLabel("这一周练了几次")).toHaveValue("2");
    await page.getByLabel("这一周练了几次").fill("1");
    await page.getByRole("button", { name: /第 1 周重来一次/ }).click();
    let requests = 0;
    await page.route(endpoint, route => {
      requests++;
      return route.fulfill({json: {ok: true, preview: {}}});
    });
    await page.getByRole("button", { name: "保存并重练第 1 周" }).click();
    await expect(page.getByText(/无法核对更正预览/)).toBeVisible();
    await expect(note).toHaveValue(text);
    expect(requests).toBe(1);
    await page.unroute(endpoint);
    await page.getByRole("button", { name: "保存并重练第 1 周" }).click();
    await expect(page.getByText("训练次数从2改为1")).toBeVisible();
    await page.getByRole("button", { name: "确认更正并保存" }).click();
    await expect(page.getByText(/已保存第 1 周复盘，第 1 周重来一次/)).toBeVisible();
    await page.getByLabel("核对哪一周").selectOption("2026-11-02");
    await expect(page.getByText(/已回填第 2 版/)).toBeVisible();
    await expect(note).toHaveValue(text);
    await page.getByLabel("核对哪一周").selectOption("2026-11-09");

    // 个人进度：有不适时往上加的规则灰掉；写一条不合规则的被拒（报错是人话），再写一条合规则的
    const firstChange = page.getByRole("row", { name: /徒手深蹲/ }).getByRole("button", { name: "改" });
    await firstChange.click();
    await page.getByRole("group", { name: "照哪条规则改" }).getByRole("button", { name: "减量" }).click();
    const pickLevel = async () => {
      const which = page.getByRole("group", { name: "改哪一项" });
      if (await which.count()) await which.getByRole("button", { name: "难度级" }).click();
    };
    await pickLevel();
    await page.getByLabel("改成").selectOption({ index: 1 });
    await page.getByLabel("哪天改的").fill("2026-11-09");
    await page.getByRole("button", { name: "照规则核对后写入" }).click();
    await expect(page.getByRole("alert").filter({ hasText: /未通过规则校验/ })).toBeVisible();
    expect(await page.getByRole("alert").filter({ hasText: /未通过规则校验/ }).innerText()).not.toMatch(CLI);
    await page.getByRole("group", { name: "照哪条规则改" }).getByRole("button", { name: "建档" }).click();
    await pickLevel();
    await page.getByLabel("改成").selectOption({ index: 1 });
    await page.getByLabel("哪天改的").fill("2026-11-02");
    await page.getByRole("button", { name: "照规则核对后写入" }).click();
    await expect(page.getByText(/已照"建档"改了「徒手深蹲」/)).toBeVisible();
    expect(await page.locator("main").innerText()).not.toMatch(CLI);

    // 65 岁以上：建档时没做入门评估，现在照表单交（含跌倒风险自查）
    const senior = await intakeInput(page, { stage: "65 岁以上", product: "65岁以上-椅子辅助版" },
      { code: "夏老", birth: "1950-05", walkBase: 20, doctorCleared: true, doctorDate: "2026-11-02" });
    await createByApi(page, api, "/api/profiles/from-intake", { input: senior, isManaged: true });
    await page.reload();
    const seniorId = await page.getByLabel("切换当前档案").locator("option", { hasText: "夏老" }).getAttribute("value");
    await page.getByLabel("切换当前档案").selectOption(seniorId!);
    await page.getByRole("button", { name: "评估与复盘" }).click();
    await page.getByRole("tab", { name: "评估", exact: true }).click();
    await expect(page.getByRole("heading", { name: "入门评估" })).toBeVisible();
    await page.getByLabel("哪天做的").fill("2026-11-02");
    const yn = async (q: RegExp | string, a: string) => page.getByRole("group", { name: q }).getByRole("button", { name: a, exact: true }).click();
    await yn("测试时有家人在旁边", "是");
    await yn("医生同意做这些测试了吗", "是");
    await page.getByLabel("医生同意的日期").fill("2026-11-02");
    await page.getByLabel(/30 秒做了几次/).fill("10");
    await yn("用手的方式", "扶椅子");
    await yn("30 秒做完了吗", "是");
    await page.getByLabel("问卷做的日期").fill("2026-11-02");
    await yn(/你是否跌倒过/, "否");
    await expect(page.getByText(/跌倒的次数是否大于等于 2 次/)).toHaveCount(0);
    await yn(/站立或行走时感到不稳/, "说不清");
    await expect(page.getByText(/跌倒的次数是否大于等于 2 次/).first()).toBeVisible(); // 说不清：接着问严重程度
    await yn(/站立或行走时感到不稳/, "否");
    await yn(/你是否担心跌倒/, "否");
    await yn("在家走路也要扶墙或用助行器", "否");
    await yn("扶着椅子也很难自己站起来", "否");
    await yn("经常头晕，或者站起来时眼前发黑", "否");
    for (const [title, secs] of [["4 米走", "3.6"], ["起立行走", "9.8"]] as const) {
      const box = page.locator(".stack", { has: page.getByRole("group", { name: new RegExp(`${title}.*测了没有`) }) }).last();
      await box.getByRole("button", { name: "测了", exact: true }).click();
      await box.getByLabel(/用时/).fill(secs);
      await box.getByLabel("测的日期").fill("2026-11-02");
      // 测试条件逐项答，不预答"否"：没答完这一项不算填完
      await expect(box.getByRole("group", { name: /平时用手杖吗/ }).locator('[aria-pressed="true"]')).toHaveCount(0);
      await box.getByRole("group", { name: /平时用手杖吗/ }).getByRole("button", { name: "否", exact: true }).click();
      await box.getByRole("group", { name: /场地防滑/ }).getByRole("button", { name: "是", exact: true }).click();
      const chair = box.getByRole("group", { name: /椅子有扶手和靠背/ });
      if (await chair.count()) await chair.getByRole("button", { name: "是", exact: true }).click();
    }
    await expect(page.getByText("还要填")).toBeVisible();
    await page.getByRole("button", { name: "提交，由服务端重算结论" }).click();
    await expect(page.getByRole("heading", { name: "结论" })).toBeVisible();
    await expect(page.getByText(/跌倒风险自查：低/).first()).toBeVisible();
    expect(await page.locator("main").innerText()).not.toMatch(CLI);

    // 65 岁以上第一段第 1 周是培训期（阶段 9）：没做掌握评估推不了第 2 周；去做掌握评估（家人在场、四项逐项是 / 否）
    await page.getByRole("tab", { name: "周复盘与个人进度" }).click();
    await expect(page.getByRole("heading", { name: "第 1 段第 1 周复盘" })).toBeVisible();
    await expect(page.getByText(/这一周是培训期（第 1 遍/)).toBeVisible();
    await expect(page.getByRole("button", { name: /推到第 2 周/ })).toBeDisabled();
    await page.getByRole("button", { name: "去做掌握评估" }).click();
    await expect(page.getByRole("heading", { name: "培训评估" })).toBeVisible();
    await page.getByLabel("哪天做的").fill("2026-11-08");
    // 设计稿"掌握评估"：四项逐项是 / 否，答完之前不能保存，下面实时写照规则会算成什么
    await expect(page.getByRole("button", { name: "保存掌握评估" })).toBeDisabled();
    await yn("评估时有家人在旁边", "有家人在");
    for (const q of [/这一周练了 2 次以上/, /每一组都跟上了呼吸/, /对照要领卡/, /每个动作都知道哪里用力/]) await yn(q, "是");
    await expect(page.locator(".ms-verdict")).toContainText("掌握");
    await expect(page.getByRole("heading", { name: "对照要领卡" })).toBeVisible();
    await page.getByRole("button", { name: "保存掌握评估" }).click();
    await expect(page.locator(".ms-verdict")).toContainText("服务端重算的结论");
    await expect(page.getByText("结论：掌握").first()).toBeVisible();
    expect(await page.locator("main").innerText()).not.toMatch(CLI);

    // 掌握了：能推到第 2 周；摔倒、差点摔倒、头晕几次都要填；填了头晕（或摔倒）不能推到下一周
    await page.getByRole("tab", { name: "周复盘与个人进度" }).click();
    await expect(page.getByText(/掌握评估：掌握/)).toBeVisible();
    await page.getByRole("group", { name: "有没有疼痛、头晕、胸闷" }).getByRole("button", { name: "没有", exact: true }).click();
    await page.getByRole("button", { name: /推到第 2 周/ }).click();
    await expect(page.getByRole("button", { name: "保存复盘" })).toBeDisabled();
    await expect(page.getByText(/还有 \d+ 项没填：.*摔倒几次/)).toBeVisible();
    await page.getByLabel("摔倒了几次", { exact: true }).fill("0");
    await page.getByLabel("差点摔倒几次", { exact: true }).fill("0");
    await page.getByLabel("头晕几次").fill("1");
    await expect(page.getByRole("button", { name: /推到第 2 周/ })).toBeDisabled();
    await expect(page.getByText(/有摔倒、差点摔倒或头晕：不能推到下一周/)).toBeVisible();
    expect(await page.locator("main").innerText()).not.toMatch(CLI);

    // 同一周更正为无头晕。先选推进再报告生病或换药时，只保存事实，不把旧选择带进请求。
    await page.getByLabel("头晕几次").fill("0");
    const advance = page.getByRole("button", { name: /推到第 2 周/ });
    await advance.click();
    await expect(advance).toHaveAttribute("aria-pressed", "true");
    await page.locator("#rv-tr").fill("3");
    for (const field of await page.locator('[data-review-field^="habits."] input').all()) await field.fill("4");
    const changed = page.locator('[data-review-field="sickOrMeds"]');
    await expect(changed.locator('[aria-pressed="true"]')).toHaveCount(0);
    await changed.getByRole("button", { name: "是", exact: true }).click();
    await expect(page.getByText(/请先只保存本周复盘/)).toBeVisible();
    await expect(advance).toHaveCount(0);
    const save = page.getByRole("button", { name: "保存复盘", exact: true });
    await expect(save).toBeDisabled();
    await page.getByRole("button", { name: /暂不安排下一周/ }).click();
    await expect(save).toBeEnabled();
    const post = page.waitForRequest(r => r.method() === "POST" && r.url().endsWith("/reviews"));
    await save.click();
    const body = (await post).postDataJSON();
    expect(body.next).toBeUndefined();
    expect(body.reviewJson).toMatchObject({ sickOrMeds: true, symptoms: false });
    await expect(page.getByText(/已保存复盘，未推进周次/)).toBeVisible();
    const base = "/api/profiles/" + seniorId;
    expect((await api(page, base)).profile.segments).toHaveLength(1);
    expect((await api(page, base + "/reviews/form", {})).changeRequired).toBe("changeAssessment");
    await page.getByRole("button", { name: "查看剩余限制" }).click();
    await page.getByRole("button", { name: "去评估", exact: true }).first().click();
    const reason = page.locator(".task-focus").filter({ hasText: "身体变化" });
    await expect(reason).toBeFocused();
    await expect(reason).toHaveAttribute("aria-pressed", "false");
  } finally {
    await srv.close();
  }
});

test("旧档补筛没有默认答案，其他运动只进周汇总，按成品查动作", async ({ page }) => {
  const srv = await startLiveTestServer();
  try {
    await page.goto(srv.baseUrl);
    await page.locator('input[name="setupCode"]').fill(srv.setupCode);
    await page.locator('input[name="password"]').fill("AdminPass123!");
    await page.locator('input[name="confirmPassword"]').fill("AdminPass123!");
    await page.getByRole("button", { name: "创建管理员并进入" }).click();
    await expect(page.getByRole("heading", { name: "尚未建立或选择档案" })).toBeVisible();
    const input = await intakeInput(page, { stage: "18–39 岁", venue: "home", product: "18-39岁-居家版", conditions: { 高血压: false } },
      { code: "旧档甲", birth: "1995-05", body: "不记", choices: ["table-row"] });
    const { id } = await createByApi(page, api, "/api/profiles/from-intake", {
      input, initialAssessment: {
        schema: ASSESS_FORMAT, date: "2026-11-02", kind: "入门", base: 0, tests: [{ id: "pushup-test", level: 2, value: 8 }]
      }
    });
    srv.beforeScreeningUpgrade(id);
    await page.reload();
    await page.getByRole("button", { name: "家庭与档案" }).click();
    await page.getByRole("button", { name: "打开筛查" }).click();
    const missing = page.locator("fieldset").filter({ hasText: "需补答" });
    await expect(missing.locator(":checked")).toHaveCount(0);
    const save = page.getByRole("button", { name: "保存本次筛查" });
    await expect(save).toBeDisabled();
    await missing.getByLabel("否").check();
    await page.getByLabel(/逐项重新核对全部答案/).check();
    await save.click();
    await expect(save).toHaveCount(0);
    await api(page, "/api/mobile/day-events", {
      profileId: id, event: {
        schema: ACTIVITY_FORMAT, id: "swim", date: "2026-11-02",
        category: "游泳", minutes: 24, symptoms: { pain: false, dizzy: false, chest: false },
      },
    });
    await page.getByRole("button", { name: "排课中心" }).click();
    await expect(page.getByText("游泳 · 1 次，共 24 分钟")).toBeVisible();
    await page.getByText("查动作和替代动作").click();
    await page.getByLabel("动作名称").fill("平板支撑");
    await page.getByRole("button", { name: "查询", exact: true }).click();
    await expect(page.getByRole("heading", { name: /平板支撑 · 已入库/ }).first()).toBeVisible();
    await expect(page.getByText("18-39岁-居家版 · 上肢推拉合练（仅减量段） 第 5 项", { exact: true })).toBeVisible();
  } finally { await srv.close(); }
});
