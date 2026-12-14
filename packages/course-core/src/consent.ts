// 有记录的确认（安全与适配 S1，`docs/安全与适配 S1 细化方案（有记录的确认、撤回和删除）.md`）：
// 风险告知、健康信息两种。确认记录不放进档案：服务端单独一张表，命令行是 profiles/<代号>/确认.json。
// 这里只放纯规则（网页、服务端、命令行共用，不用 node 模块）：版本怎么算、谁要确认、缺了拦哪里、告知文字。
import { hash } from "./plan.ts";
import type { Issue } from "./types.ts";

export const CONSENTS_FORMAT = "yangxia.consents/1";
/** 应用层告知文字的版本：文字有实质改动才加 1（改措辞不加），所有人下次要重新确认。 */
export const RISK_TEXT_VERSION = 1;
export const HEALTH_TEXT_VERSION = 3;
/** 菜单用全家餐饮模板自己的《安全须知》（S1 决定 15）。 */
export const MENU_PRODUCT = "全家餐饮模板";

export type ConsentKind = "风险告知" | "健康信息";
export type ConsentBy = "本人" | "监护人";
export type ConsentVia = "网页" | "网页·当面" | "手机" | "命令行";
/** 风险告知给哪件事用：训练（档案现在的成品）、菜单（全家餐饮模板）。 */
export type ConsentScope = "训练" | "菜单";
export const CONSENT_KINDS: readonly ConsentKind[] = ["风险告知", "健康信息"];
export const CONSENT_BYS: readonly ConsentBy[] = ["本人", "监护人"];
export const CONSENT_VIAS: readonly ConsentVia[] = ["网页", "网页·当面", "手机", "命令行"];
export const CONSENT_AGES: readonly string[] = ["a06", "a13", "a18", "a40", "a65"];

export interface ConsentRecord {
  kind: ConsentKind;
  /** 确认时的版本（riskVersion / healthVersion 算出来的）。 */
  version: string;
  by: ConsentBy;
  via: ConsentVia;
  /** 确认那天（档案时区）。 */
  date: string;
  /** 当时的成品、模板版本：只作证据，不进版本。菜单的风险告知，成品写 全家餐饮模板。 */
  product?: string;
  templateVersion?: string;
}

export interface ConsentsFile {
  schema: typeof CONSENTS_FORMAT;
  records: ConsentRecord[];
}

const YMD = /^\d{4}-\d{2}-\d{2}$/;
const RECORD_KEYS = ["kind", "version", "by", "via", "date", "product", "templateVersion"];

/** 确认.json 的格式检查（命令行；服务端存表，不走这里）。和 contracts/consent.schema.json 一致。 */
export function validateConsentsFile(raw: unknown, path = "确认.json"): Issue[] {
  const out: Issue[] = [];
  const err = (p: string, message: string) => out.push({ level: "error", path: p ? `${path} ${p}` : path, message });
  const o = raw as Record<string, unknown> | null;
  if (!o || typeof o !== "object" || Array.isArray(o)) return [{ level: "error", path, message: "要是一个对象 { schema, records }" }];
  if (o.schema !== CONSENTS_FORMAT) err("schema", `schema 要写 ${CONSENTS_FORMAT}`);
  if (!Array.isArray(o.records)) {
    err("records", "records 要是数组");
    return out;
  }
  for (const k of Object.keys(o)) if (k !== "schema" && k !== "records") err(k, `不认识的项 ${k}`);
  (o.records as unknown[]).forEach((r0, i) => {
    const r = r0 as Record<string, unknown> | null;
    const p = `records[${i}]`;
    if (!r || typeof r !== "object" || Array.isArray(r)) return err(p, "每一条确认要是对象");
    if (!CONSENT_KINDS.includes(r.kind as ConsentKind)) err(`${p}.kind`, "kind 写 风险告知 / 健康信息");
    if (typeof r.version !== "string" || !/^[RH]\d+-/.test(r.version)) err(`${p}.version`, "version 是确认时的版本（R 或 H 开头），由确认命令写");
    if (!CONSENT_BYS.includes(r.by as ConsentBy)) err(`${p}.by`, "by 写 本人 / 监护人");
    if (!CONSENT_VIAS.includes(r.via as ConsentVia)) err(`${p}.via`, "via 写 网页 / 网页·当面 / 手机 / 命令行");
    if (typeof r.date !== "string" || !YMD.test(r.date)) err(`${p}.date`, "date 写 YYYY-MM-DD");
    for (const k of ["product", "templateVersion"]) if (r[k] !== undefined && typeof r[k] !== "string") err(`${p}.${k}`, `${k} 要是文字`);
    for (const k of Object.keys(r)) if (!RECORD_KEYS.includes(k)) err(`${p}.${k}`, `不认识的项 ${k}`);
  });
  return out;
}

// ---------- 版本 ----------

/**
 * 成品正文里的《安全须知》一节（训练成品"## 安全须知……"，6–12 岁"## 给家长的安全须知……"，全家餐饮模板也有一节），
 * 从标题读到下一个同级或更高级的标题；规整：去掉行尾空白、连续空行并成一行、首尾空白去掉。找不到返回 null。
 */
export function safetySection(md: string): string | null {
  const lines = md.replace(/\r\n?/g, "\n").split("\n");
  const start = lines.findIndex((l) => /^## (给家长的)?安全须知/.test(l));
  if (start < 0) return null;
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i++) {
    if (/^#{1,2} /.test(lines[i])) {
      end = i;
      break;
    }
  }
  const out: string[] = [];
  for (const l of lines.slice(start, end).map((x) => x.replace(/\s+$/, ""))) if (!(l === "" && out[out.length - 1] === "")) out.push(l);
  return out.join("\n").trim();
}

/** 风险告知的版本：只看应用层文字版本和这一节的内容；换成品而内容一样的不变（S1 决定 12）。 */
export function riskVersion(section: string): string {
  return `R${RISK_TEXT_VERSION}-${hash(section)}`;
}

export type ConsentRegion = "境内" | "境外" | "本机";

/**
 * 健康信息发给谁：服务端照系统设置的大模型服务商和它在哪（不看有没有 API Key：恢复备份去掉了 Key，版本不变）；
 * 命令行固定是"命令行"（agent 读档案时会发给 agent 用的模型服务）。
 */
export type ConsentChannel =
  | { channel: "服务端"; provider: string | null; region: ConsentRegion | null; label?: string }
  | { channel: "命令行" };

export function healthVersion(c: ConsentChannel): string {
  if (c.channel === "命令行") return `H${HEALTH_TEXT_VERSION}-命令行`;
  if (!c.provider) return `H${HEALTH_TEXT_VERSION}-无`;
  // 自己填了地址的：地址换了就是换了一家，哈希进版本
  return `H${HEALTH_TEXT_VERSION}-${c.provider}${c.label ? `.${hash(c.label)}` : ""}-${c.region ?? "未声明"}`;
}

/** 成人自托管准备页单独核对本次收集范围。旧 H3 记录本身不含这部分。 */
export const PREPARATION_NOTICE = [
  "建档准备会记录实际筛查日、入门评估日、开始日、本人核对的训练频率及日期、各项需核实的事实和本次医生意见覆盖的事项及日期。有运动测试时只留本人已核对当天要求的标记，不保留逐题回答。",
  "40–64 岁另记是否从未体检、是否已拿到结果和是否量过血压，只记是、否和核对日期，不存血压数值、报告或意见内容。",
  "可以一次完成，也可以在筛查答齐后选择保存进度。准备记录由家里的自托管服务保管，不发给模型。由原办理账号继续，代管时需要本人在场。已关联的本人账号可以删除准备记录。未提交的内容关闭页面后会丢失。",
  "在网页“家庭与档案”中可以删除准备记录。开始第 1 周后必要依据随档案保留，未开始的进度最晚保留到筛查过期。备份及删除范围同上。",
].join("\n");
export const PREPARATION_NOTICE_VERSION = "P1-" + hash(PREPARATION_NOTICE);

// ---------- 谁要确认 ----------

export interface ConsentNeed {
  kind: ConsentKind;
  by: ConsentBy;
}

/**
 * 这份档案要哪几条确认（S1 细化方案 3.4）。在校的未成年人系统里只有学段、算不出满没满 14 岁，所以未成年人一律要监护人；
 * 13–17 岁再加本人。`managed` 不改要求，只影响谁能确认（服务端按会话推），这里也必须传，免得调用的地方漏想。
 * 不认识的年龄段直接报错，不按成年人放过。
 */
export function requiredConsents(age: string, opts: { managed: boolean }): ConsentNeed[] {
  void opts.managed;
  if (!CONSENT_AGES.includes(age)) throw new RangeError(`不认识的年龄段「${age}」`);
  const both = (by: ConsentBy): ConsentNeed[] => [{ kind: "健康信息", by }, { kind: "风险告知", by }];
  if (age === "a06") return both("监护人");
  if (age === "a13") return [...both("监护人"), ...both("本人")];
  return both("本人");
}

export interface ConsentContext {
  age: string;
  managed: boolean;
  /** 查的是哪件事的风险告知：训练、菜单的记录分开算，互不顶替。 */
  scope: ConsentScope;
  /** 现在的风险告知版本；成品里找不到《安全须知》时是 null（报错，不放行）。 */
  riskVersion: string | null;
  healthVersion: string;
}

export interface ConsentGap {
  kind: ConsentKind;
  by: ConsentBy;
  scope: ConsentScope;
  /** 缺：从来没确认过；过期：确认过，但都不是现在的版本。 */
  status: "缺" | "过期";
  want: string | null;
  have?: string;
}

/** 这条记录算不算这一条要求的（风险告知按训练、菜单分开）。 */
function matches(r: ConsentRecord, need: ConsentNeed, scope: ConsentScope): boolean {
  if (r.kind !== need.kind || r.by !== need.by) return false;
  return need.kind === "健康信息" || (r.product === MENU_PRODUCT) === (scope === "菜单");
}

/**
 * 这一版确认算不算数：一样就算；现在没有大模型服务商（H…-无）的，确认过发给哪一家的都算——
 * 取消服务商、恢复备份后没有服务商，不让已有的确认失效。
 */
function satisfies(version: string, want: string): boolean {
  const none = /^(H\d+-)无$/.exec(want);
  return version === want || (!!none && version.startsWith(none[1]) && version !== `${none[1]}命令行`);
}

/** 缺哪几条：同一种、同一个人（风险告知还要同一件事），有一条是现在的版本就算齐。 */
export function consentGaps(records: readonly ConsentRecord[], ctx: ConsentContext): ConsentGap[] {
  const out: ConsentGap[] = [];
  for (const need of requiredConsents(ctx.age, { managed: ctx.managed })) {
    const want = need.kind === "风险告知" ? ctx.riskVersion : ctx.healthVersion;
    const mine = records.filter((r) => matches(r, need, ctx.scope));
    if (want && mine.some((r) => satisfies(r.version, want))) continue;
    const base = { ...need, scope: ctx.scope, want };
    if (!mine.length) out.push({ ...base, status: "缺" });
    else out.push({ ...base, status: "过期", have: [...mine].sort((a, b) => a.date.localeCompare(b.date)).pop()!.version });
  }
  return out;
}

/**
 * 拦在哪（S1 细化方案 3.5）：
 * - 出课：风险告知和健康信息的收集范围都要有效。仅模型渠道变化时仍可练。
 * - 助手：助手读这份档案、绑档案的对话发消息——健康信息缺或过期都拦。
 * - 收筛查：建档先核对监护人，青少年本人可以绑定后确认。收记录时按全部角色核对。
 */
export type ConsentGate = "出课" | "助手" | "收筛查" | "收记录";

/** 这个关要拦的缺口（成品里没有《安全须知》的风险告知不在里面，见 consentIssues 的 CONSENT_NO_SECTION）。 */
export function blockingGaps(records: readonly ConsentRecord[], ctx: ConsentContext, gate: ConsentGate): ConsentGap[] {
  return consentGaps(records, ctx).filter((g) => {
    if (g.kind === "风险告知") return gate === "出课" && g.want !== null;
    if (gate === "收筛查" && ctx.age === "a13" && g.by !== "监护人") return false;
    if (gate === "助手") return true;
    // 同一人可在多种渠道确认过，不能只看最后一条。命令行的处理范围与服务端不同。
    const prefix = /^H\d+-/.exec(ctx.healthVersion)?.[0];
    return !prefix || !records.some(r => r.kind === "健康信息" && r.by === g.by &&
      r.version.startsWith(prefix) && r.version.length > prefix.length &&
      r.version.endsWith("-命令行") === ctx.healthVersion.endsWith("-命令行"));
  });
}

export function gapMessage(g: ConsentGap): string {
  const what = g.kind === "风险告知" && g.scope === "菜单" ? "菜单的「风险告知」" : `「${g.kind}」`;
  return g.status === "缺"
    ? `缺${g.by}对${what}的确认`
    : `${g.by}对${what}的确认是旧版本（${g.have}），要${g.by}重新确认（现在是 ${g.want}）`;
}

export function consentIssues(records: readonly ConsentRecord[], ctx: ConsentContext, gate: ConsentGate): Issue[] {
  const out: Issue[] = [];
  if (gate === "出课" && ctx.riskVersion === null) {
    out.push({ level: "error", path: "确认", code: "CONSENT_NO_SECTION", message: "成品里找不到《安全须知》一节，没法确认风险告知：先把模板更新好" });
  }
  for (const g of blockingGaps(records, ctx, gate)) {
    out.push({ level: "error", path: "确认", code: g.status === "缺" ? "CONSENT_MISSING" : "CONSENT_OUTDATED", message: gapMessage(g) });
  }
  return out;
}

// ---------- 告知文字 ----------

/**
 * 风险告知全文：应用层几句 + 成品《安全须知》原文。涉及医学的不另写，也不比原文松：
 * 65 岁以上引原文"开始前都要先问医生"；不写"医生同意了就能开始"（孕期、产后 6 个月内医生同意也不出计划）。
 * audience 是看的人：本人，或者监护人（替孩子看）。
 */
export function riskNoticeText(o: { audience: ConsentBy; age: string; section: string; productName: string; scope: ConsentScope }): string {
  const head = [`开始之前请看完（${o.productName}）：`, ""];
  const tail = ["- 养夏只给个人和家庭自用，不是对外的健身指导、营养咨询服务。", "", "以下是《安全须知》的原文：", "", o.section];
  if (o.scope === "菜单") {
    return [
      ...head,
      "- 菜单不是医学建议，也不是给某个人的营养处方，不能替代医生、注册营养师的判断；模板目前未经专业审核。",
      "- 家里有下面写的情况，先问医生或营养师。",
      ...tail,
    ].join("\n");
  }
  const who = o.audience === "监护人" ? "孩子" : "你";
  const doctor = o.age === "a65"
    ? "- 成品原话：\"65 岁以上的朋友，开始前都要先问医生。\" 安全筛查请如实回答。"
    : "- 下面\"先问医生\"的情况，有一项是\"是\"，先问医生。安全筛查请如实回答。";
  return [
    ...head,
    "- 这份计划不是医学建议，不能替代医生的判断；计划目前未经专业审核。",
    doctor,
    `- ${who}练的时候疼痛、头晕、胸闷，马上停下，照下面的原文处理。`,
    ...tail,
  ].join("\n");
}

const PROVIDER_LABEL: Record<string, string> = { deepseek: "DeepSeek", openai: "OpenAI", anthropic: "Anthropic" };

/** 健康信息会发给谁（给人看的名字）；没有配置的是 null。 */
export function channelName(c: Extract<ConsentChannel, { channel: "服务端" }>): string | null {
  return c.provider ? (c.label ?? PROVIDER_LABEL[c.provider] ?? c.provider) : null;
}

/** 记哪些：按年龄段，照 contracts 和 rules.json 里这个年龄段真会记的列（consent.test.ts 逐项核对，新加了健康项就要补进来）。 */
export function recordedItems(age: string): string[] {
  if (!CONSENT_AGES.includes(age)) throw new RangeError(`不认识的年龄段「${age}」`);
  const screening = "安全筛查每一项的是 / 否；问过医生的，记医生同意的日期和转述的医生意见（请不要说病名、用药）";
  const daily = "起床和上床时间";
  if (age === "a06") {
    return [
      screening,
      daily,
      "周复盘：打卡天数、每项习惯做到几天、生病几天、有没有疼痛、头晕、胸闷，备注",
      "触发评估的原因（比如生病住院）和日期，备注",
      "学段和入学年份",
      "不记身高、体重、腰围",
    ];
  }
  const training = [
    screening,
    daily,
    "当天状态记日期、结论、有没有疼痛、头晕或胸闷、完成的放松项目。为防止重复开练和过早恢复，保留课程关联、触发评估对应的报告编号、待核和恢复限制。需要先问医生时，另记本次同意恢复的日期和对应记录。逐题回答只在设备上临时使用，不记具体原因",
    "其他运动记日期、类别、大约多少分钟和有没有上述不适。断网时先存在手机上，联网后同步。家庭管理页按周汇总",
    "练习记录：每次练了什么、感受、有没有疼痛、头晕、胸闷，备注（请不要写病名、用药、血压体重数字）",
    "周复盘：训练次数、其中最低可行次数、打卡天数、每项习惯做到几天、有没有疼痛、头晕、胸闷，备注",
    "新手培训期第 1 周的掌握自查（每项是 / 否），触发评估的原因（比如生病住院、摔倒）和日期，备注",
  ];
  if (age === "a13") {
    return [
      ...training,
      "最近 3 个月每周几天力量练习",
      "训练用到的条件，每项只记是 / 否（有没有地方跳、家长在不在旁边）",
      "学段和入学年份（不在校的记出生年月）",
      "不记身高、体重、腰围",
    ];
  }
  if (age === "a65") {
    return [
      ...training,
      "评估里成品要的测量（30 秒坐站的次数）、没做完的原因、家人在不在场",
      "训练用到的条件，只记是 / 否（家里有没有别人）",
      "跌倒风险自查：每一问的是 / 否、两项步态的秒数和测试条件，等级由命令算出；正式跌倒风险评估的日期和医生说的等级",
      "练前发生摔倒或差点摔倒也会单独记下。每周摔倒、差点摔倒、头晕几次；有没有生病、换药，体重有没有明显下降（都只记次数或是 / 否，不记数字）",
      "加项的医生同意日期，加了、减了哪一项。去掉上下台阶时，保留加项时家里有人的记录。每次练前另问家人是否在旁边，这次的回答不存进档案",
      "每天散步时长、出生年月（只到月）",
      "不记身高、体重、腰围",
    ];
  }
  return [
    ...training,
    "评估里成品要的测量（比如俯卧撑个数、靠墙静蹲秒数）；最近 3 个月每周几天力量练习、想先从哪方面入手",
    "训练用到的条件，每项只记是 / 否（有没有高血压、有氧加量问没问过医生、BMI 到没到 37.5" + (age === "a40" ? "、骨量低或骨质疏松" : "") + "）",
    "高血压情况变了，核对旧的静蹲秒数时，可能保留原来明确没有高血压的记录",
    ...(age === "a40" ? ["开始前做没做体检、血压达没达标（只记是 / 否）", "建档后明确有骨量低或骨质疏松时，记下这次变更的日期"] : []),
    "有氧稳态自查过没过（只记是 / 否）",
    "稳定期选的目标；选减脂的：每周体重、每周中等强度有氧分钟数、练完有没有没力气；有没有医生或营养师给的减重方案（不记内容）；选目标前进食困扰那一问，只记\"问过\"或\"只能保持\"，不记答案",
    "医生同意按计划减重、有氧加量的日期；BMI 不到 18.5 选增肌的，医生或营养师同意的日期",
    "身高、体重、腰围：只在你选了\"记\"以后才记（身高只量一次）",
    "出生年月（只到月）",
  ];
}

/** 健康信息全文（单独一条，不和别的捆在一起）。 */
export function healthNoticeText(o: { audience: ConsentBy; age: string; channel: ConsentChannel; code?: string }): string {
  const whose = o.audience === "监护人" ? "孩子的" : "你的";
  const lines = [
    `养夏要记下${whose}这些和健康有关的信息（不记病名、用药、血压数值、体检报告）：`,
    ...recordedItems(o.age).map((x) => `  - ${x}`),
    "",
    "为什么要记：决定能不能出计划、出哪个版本、哪些动作要换成保守的做法、什么时候不能加量。",
    "",
  ];
  if (o.channel.channel === "命令行") {
    const dir = o.code ? `profiles/${o.code}/` : "profiles/<代号>/";
    lines.push(
      `存在哪：这台电脑的 ${dir} 目录里，不进 git。`,
      "发给谁：agent 读档案时，内容会作为对话发给 agent 用的模型服务处理（比如 Anthropic，在境外）；除此之外不发往任何地址。",
      `不想用了：删掉 ${dir} 目录。删不到的：已经发给模型服务的内容（agent 在本机的对话记录要自己清）、已经发到手机或别人手里的课程包和练习记录。`,
    );
  } else {
    const c = o.channel;
    const name = channelName(c);
    lines.push(
      "存在哪、谁能读到：部署养夏的那台服务器的数据目录里，也在自动备份、导出的备份和手机缓存里；部署的人和每一个管理员，技术上都能读到。",
      name
        ? `发给谁：配置了大模型助手。和助手对话时，你说的话和档案摘要（包括筛查、训练条件和当周活动、不适汇总这类健康信息）会发给「${name}」（${c.region ?? "在哪没有声明"}）。`
        : "发给谁：没有配置大模型，不发给任何人。",
      "不想用了可以撤回：在手机上撤回，马上停课、停助手；在网页上撤回并删除，档案、课程、练习记录、复盘、评估和绑这份档案的助手对话都删掉，自动备份到期清掉。",
      "删了以后还留着的：什么时候确认、什么时候撤回、看的是哪一版告知、谁操作的，还有档案和账号的编号（没有代号，没有健康内容）。",
      "删不到的：已经发给大模型服务商的内容、别人手里的手动备份、以前从命令行导入时的原文件；不绑档案的助手对话要自己在对话页删；家里别人的档案、全家菜单里写到的；已经下到手机上的课，手机联网之前还能打开；硬盘、快照这一层做不到物理擦除。",
    );
  }
  if (o.age === "a06" || o.age === "a13") lines.push("", o.audience === "监护人" ? "孩子的信息由你（监护人）确认。" : "你的监护人也要确认。");
  return lines.join("\n");
}

// ---------- 打字确认 ----------

export const CONSENT_PHRASE = "我看过了，同意";

/** 本人打的字是不是那句话（半角逗号、多余空白、句末句号都算）。 */
export function isConsentPhrase(answer: string): boolean {
  return answer.replace(/\s+/g, "").replace(/,/g, "，").replace(/[。.]$/, "") === CONSENT_PHRASE;
}
