// 网页 e2e 共用：照分步建档向导一步一步建档（每一步先断言没有预选、预填）。
import { expect, type Page } from "@playwright/test";

export interface Persona {
  code: string;
  stage: string;
  /** 给谁：不写按学段（小学、初中、高中是未成年人，其余是自己）；代管的成年人写 managed。 */
  who?: "self" | "managed" | "minor";
  /** 代管成年人的安全须知：现在一起看（默认）、以后本人在手机上看。 */
  riskLater?: boolean;
  /** 关联的成员账号。 */
  member?: string;
  /** 18–64 岁的场地选项原话。 */
  venue?: string;
  product: string;
  /** 直接进稳定期（有基础）。 */
  direct?: boolean;
  /** 安全筛查里答"是"的项（原话的一部分）；其余答"否"。 */
  screeningYes?: string[];
  /** 医生同意的日期（筛查有"是"或 65 岁以上时）；不写就选"还没问"。 */
  doctorDate?: string;
  /** 训练条件：问法原话的一部分 → 是 / 否（不写的保持"没确认"）。 */
  conditions?: [string, "是" | "否"][];
  /** "重度肥胖"当场算：身高、体重（只在浏览器里算，交的是是 / 否）和应该得出的答案。 */
  bmi?: { height: string; weight: string; expect: "是" | "否" };
  /** 器材：按先后点的名字。 */
  gear?: string[];
  birth?: string;
  school?: { stage: string; entry: string };
  body?: "记" | "不记";
  walkBase?: string;
  focus?: string[];
  wake?: string;
  startDate: string;
  /** 入门评估：在第 7 步里填；"later" 是以后再做。 */
  entry: "later" | ((page: Page) => Promise<"exit" | void>);
  afterScreen?: () => Promise<"exit" | void>;
  atDayCheck?: () => Promise<"exit" | void>;
  atReview?: () => Promise<"exit" | void>;
  saveComplete?: boolean;
  /** 点"创建档案"之前做的事（比如服务端换了服务商：看过以后告知变了，要重新看）。 */
  beforeCreate?: () => Promise<void>;
}

const WHO = { self: "我自己", managed: "家里的老人、成年人", minor: "未成年人" };

/** 看完告知、勾上：没滚到底勾不了。 */
export async function readNotice(page: Page, region: RegExp): Promise<void> {
  const box = page.getByRole("region", { name: region });
  await expect(box).toBeVisible();
  const check = page.locator(".consent-check input");
  if (await box.evaluate((el) => el.scrollHeight > el.clientHeight + 8)) await expect(check).toBeDisabled();
  await box.evaluate((el) => { el.scrollTop = el.scrollHeight; el.dispatchEvent(new Event("scroll")); });
  await expect(check).toBeEnabled();
  await check.check();
}

const next = (page: Page) => page.getByRole("button", { name: "下一步", exact: true }).click();

export async function createProfileByWizard(page: Page, p: Persona): Promise<void> {
  const adult = p.stage === "18–39 岁" || p.stage === "40–64 岁";
  // 第 1 步：使用范围、给谁、代号
  await expect(page.getByRole("heading", { name: "建档之前" })).toBeVisible();
  await expect(page.getByText("只给家里人自用")).toBeVisible();
  await expect(page.getByRole("button", { name: "下一步", exact: true })).toBeDisabled();
  const who = p.who ?? (/^(小学|初中|高中)/.test(p.stage) ? "minor" : "self");
  const whoGroup = page.getByRole("group", { name: "这份档案给谁" });
  await expect(whoGroup.locator('[aria-pressed="true"]')).toHaveCount(0);
  await whoGroup.getByRole("button", { name: WHO[who] }).click();
  if (p.member) await page.getByLabel(/关联的成员账号/).selectOption({ label: p.member });
  await page.getByLabel(/档案代号/).fill(p.code);
  if (p.member) await page.getByLabel(/关联账号由这位使用者本人独用/).check();
  if (who !== "self") await next(page);

  // 第 2 步：按对象只展示适用的学段或年龄段，学龄前无计划。
  const stages = page.getByRole("group", { name: "使用者处于哪个阶段" });
  await expect(stages.getByRole("button", { name: /学龄前/ })).toHaveCount(0);
  await expect(stages.getByRole("button", { name: who === "minor" ? /18–39|40–64|65 岁以上/ : /小学|初中|高中/ })).toHaveCount(0);
  await expect(page.getByRole("button", { name: p.stage, exact: false }).first()).toHaveAttribute("aria-pressed", "false");
  await page.getByRole("button", { name: new RegExp(`^${p.stage}`) }).click();
  if (p.venue) await page.getByRole("button", { name: p.venue }).click();
  await next(page);

  // 第 3 步：健康信息（问任何身体情况之前；没看完、没勾不能往下）
  await expect(page.getByRole("heading", { name: /这些健康信息/ })).toBeVisible();
  await expect(page.getByRole("button", { name: "下一步", exact: true })).toBeDisabled();
  await readNotice(page, /健康信息告知全文/);
  await next(page);

  // 第 4 步：成品（只列起始期，不含附册；推荐只是标出来）
  await expect(page.getByRole("button", { name: /附册/ })).toHaveCount(0);
  await expect(page.getByRole("button", { name: /稳定期/ })).toHaveCount(0);
  await page.getByRole("button", { name: new RegExp(p.product) }).click();
  if (adult) {
    await expect(page.getByLabel(/出生年月/)).toHaveValue("");
    await page.getByLabel(/出生年月/).fill(p.birth!);
    await page.getByLabel(/所在时区/).fill("Asia/Shanghai");
  }
  if (p.direct) await page.getByLabel("有训练基础，直接从稳定期开始").check();
  await next(page);

  // 第 5 步：安全须知（这份成品的原文）
  await expect(page.getByRole("heading", { name: "安全须知", exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "下一步", exact: true })).toBeDisabled();
  if (who === "managed" && p.riskLater) await page.getByRole("button", { name: adult ? /稍后由本人当面看/ : /以后本人在手机上看/ }).click();
  else {
    if (who === "managed") await page.getByRole("button", { name: /现在一起看/ }).click();
    await readNotice(page, /安全须知全文/);
  }
  await next(page);

  // 第 6 步：安全筛查逐项答（不预选）
  const groups = page.locator('.qbox [role="group"]');
  if (adult) await expect(groups).toHaveCount(12);
  const n = await groups.count();
  for (let i = 0; i < n; i++) {
    const g = groups.nth(i);
    await expect(g.locator('[aria-pressed="true"]')).toHaveCount(0);
    const label = (await g.getAttribute("aria-label")) ?? "";
    const yes = (p.screeningYes ?? []).some((x) => label.includes(x));
    await g.getByRole("button", { name: yes ? "是" : "否", exact: true }).click();
  }
  if (await p.afterScreen?.() === "exit") return;
  if (p.stage === "40–64 岁") {
    const bone = page.getByRole("group", { name: "骨量低或骨质疏松" });
    await expect(bone.getByRole("button", { name: "没确认" })).toHaveAttribute("aria-pressed", "true");
    const answer = p.conditions?.find(([ask]) => ask.includes("骨质疏松"))?.[1];
    if (answer === "否" && !p.screeningYes?.length) {
      // 其余全否时，仅这一项为是也必须询问医生同意。
      await bone.getByRole("button", { name: "是", exact: true }).click();
      await expect(page.getByRole("button", { name: "已明确同意按这份计划练习", exact: true })).toBeVisible();
    }
    if (answer) await bone.getByRole("button", { name: answer, exact: true }).click();
    if (answer === "否" && !p.screeningYes?.length) {
      await expect(page.getByRole("button", { name: "已明确同意按这份计划练习", exact: true })).toHaveCount(0);
    }
    await page.getByRole("group", { name: /近一年内做过体检吗/ }).getByRole("button", { name: "是，已拿到结果" }).click();
    await page.getByRole("group", { name: /量过血压/ }).getByRole("button", { name: "是", exact:true }).click();
  }
  if (p.doctorDate) {
    await page.getByRole("button", { name: adult ? "已明确同意按这份计划练习" : "同意了" }).click();
    await page.getByLabel("医生同意的日期").fill(p.doctorDate);
  } else if (await page.getByRole("button", { name: "还没问" }).count()) {
    await page.getByRole("button", { name: "还没问" }).click();
  }
  await next(page);

  // 第 7 步：训练条件（默认"没确认"）、器材（不预选）
  for (const [ask, v] of p.conditions ?? []) {
    if (p.stage === "40–64 岁" && ask.includes("骨质疏松")) continue;
    await page.getByRole("group", { name: new RegExp(ask) }).getByRole("button", { name: v, exact: true }).click();
  }
  if (p.bmi) {
    await page.getByLabel("身高（厘米）").fill(p.bmi.height);
    await page.getByLabel("体重（公斤）").fill(p.bmi.weight);
    await page.getByRole("button", { name: "算一下" }).click();
    await expect(page.getByRole("status")).toContainText(`记"${p.bmi.expect}"`);
    await expect(page.getByRole("group", { name: /BMI 有没有到/ }).getByRole("button", { name: p.bmi.expect, exact: true })).toHaveAttribute("aria-pressed", "true");
  }
  for (const g of p.gear ?? []) await page.getByRole("button", { name: new RegExp(g) }).click();
  const pilot = adult && who === "self" && !p.direct && /居家版|纯徒手版/.test(p.product);
  if (pilot) await expect(page.getByRole("group", { name: "体重、腰围记不记" })).toBeVisible();
  else await next(page);

  // 第 8 步：基本信息（不预填）
  if (p.birth && !adult) {
    await expect(page.getByLabel(/出生年月/)).toHaveValue("");
    await page.getByLabel(/出生年月/).fill(p.birth);
  }
  if (p.school) {
    // 学段就是第 2 步选的，不再问一次
    await expect(page.locator("#wz-ss")).toContainText(p.school.stage);
    await page.locator("#wz-se").fill(p.school.entry);
  }
  if (p.body) await page.getByRole("group", { name: "体重、腰围记不记" }).getByRole("button", { name: p.body, exact: true }).click();
  if (p.walkBase) await page.getByLabel(/现在每天散步大约几分钟/).fill(p.walkBase);
  for (const f of p.focus ?? []) await page.getByRole("group", { name: "想先从哪方面入手" }).getByRole("button", { name: f }).click();
  if (!adult) await page.getByLabel("开始日期").fill(p.startDate);
  else await expect(page.getByLabel("开始日期")).toHaveCount(0);
  if (p.wake) await page.getByLabel("平时几点起床").fill(p.wake);
  await next(page);

  // 第 9 步：入门评估
  if (adult && !p.product.includes("健身房")) {
    await expect(page.getByLabel("做的是第几级")).toHaveCount(0);
    if (await p.atDayCheck?.()==="exit") return;
    await page.getByRole("button", {name:"已核对今天的要求，继续"}).click();
  }
  if (p.entry === "later") await page.getByLabel(/以后再做/).check();
  else if (await p.entry(page)==="exit") return;
  await next(page);

  // 核对、创建
  await expect(page.getByRole("heading", { name: "核对一遍" })).toBeVisible();
  if (adult) {
    await expect(page.getByText("第 1 周开始日　" + p.startDate)).toBeVisible();
    if (await p.atReview?.()==="exit") return;
    if (p.saveComplete) {
      await page.getByRole("button",{name:"以后再开始"}).click();
      await expect(page.getByText("已保存「" + p.code + "」的准备进度")).toBeVisible();
      return;
    }
    await page.getByRole("button", {name:"今天开始第 1 周"}).click();
    await expect(page.getByText(new RegExp(`已建档「${p.code}」`))).toBeVisible();
    return;
  }
  await p.beforeCreate?.();
  await page.getByRole("button", { name: "创建档案", exact: true }).click();
  if (p.beforeCreate) {
    // 看过以后变了：回到健康信息那一步，说清楚，重新看、重新勾才能往下
    await expect(page.getByRole("heading", { name: /这些健康信息/ })).toBeVisible();
    await expect(page.getByRole("alert")).toContainText("「健康信息」的告知在看过以后变了");
    await expect(page.getByRole("button", { name: "下一步", exact: true })).toBeDisabled();
    await readNotice(page, /健康信息告知全文/);
    await expect(page.getByRole("alert")).toHaveCount(0);
    for (let i = 0; i < 7; i++) await next(page);
    await page.getByRole("button", { name: "创建档案", exact: true }).click();
  }
  await expect(page.getByText(new RegExp(`已建档「${p.code}」`))).toBeVisible();
}

type Api = (page: Page, path: string, body?: unknown) => Promise<any>;

/** 用接口建档（不走向导的规格用）：照现在的告知版本带上健康信息、安全须知的确认。 */
export async function createByApi(page: Page, api: Api, path: "/api/profiles" | "/api/profiles/from-intake", body: Record<string, any>): Promise<any> {
  let age: string;
  let product: string;
  if (body.profile) {
    age = body.profile.age;
    product = body.profile.segments?.at(-1)?.product ?? body.profile.product;
  } else {
    const {stage,venue,product:name,direct} = body.input.answers;
    const form = (await api(page, "/api/intake/form", {stage,venue,product:name,direct})).form;
    age = form.age;
    product = body.input.answers.direct && form.direct ? form.direct.product : body.input.answers.product;
  }
  const by = age === "a06" || age === "a13" ? "监护人" : "本人";
  const consents = [];
  const adult = (age==="a18" || age==="a40") && !!body.initialAssessment;
  for (const kind of ["健康信息", "风险告知"]) {
    const q = new URLSearchParams({ kind, audience: by, age, product });
    if (adult && kind==="健康信息") q.set("preparation","1");
    const { notice } = await api(page, `/api/consents/notice?${q}`);
    consents.push({ kind, by, seenVersion: notice.version, ...(body.isManaged && by === "本人" ? { inPerson: true } : {}) });
  }
  if (!adult) return api(page, path, { ...body, consents });
  const p = body.profile;
  const input = body.input ?? {
    code:p.code,birth:p.birth,timezone:p.timezone,startDate:p.startDate,body:p.body,focus:p.focus?.areas,choices:p.choices,
    answers:{ stage:p.stage,venue:p.venue,product:p.product.replace("（稳定期）",""),direct:p.segments[0].phase==="稳定",
      screening:Object.fromEntries(p.screening.answers.map((a:any)=>[a.item,a.answer])), conditions:p.conditions },
  };
  const identity = {code:input.code,age,timezone:input.timezone,isManaged:!!body.isManaged,memberUserId:body.memberUserId};
  const health = await api(page,"/api/intake/receipt",{...identity,consent:consents[0]});
  const risk = await api(page,"/api/intake/receipt",{...identity,product,health:health.receipt,consent:consents[1]});
  const route = "/api/intake/prepare";
  const payload = { input, consents,isManaged:body.isManaged, memberUserId:body.memberUserId,memberVerified:body.memberVerified,
    gate:age === "a40" && body.initialAssessment?.prereqs ?
      { prereqs:body.initialAssessment.prereqs, checkupReady:body.initialAssessment.prereqs.checkup === true } : {},
    asOf:risk.today, receipts:{health:health.receipt,risk:risk.receipt} };
  const checked = await api(page,route,{...payload,action:"check"});
  const gate = {...payload.gate,dayChecked:checked.gate.needsTest};
  const opened = await api(page,route,{...payload,action:"open",ticket:checked.ticket,gate});
  return api(page,route,{...payload,action:"start",ticket:opened.ticket,gate,initialAssessment:body.initialAssessment});
}


export async function fillStarterTests(page: Page) {
  await page.getByRole("group", { name: "最近 3 个月平均每周几天力量练习" }).getByRole("button", { name: "0 天" }).click();
  await page.getByLabel("做的是第几级").selectOption({label:"第 3 级 · 跪姿俯卧撑"});
  await page.getByLabel("做了几次").fill("8");
  await page.getByLabel("坚持了几秒").fill("30");
}
