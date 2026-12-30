// 养夏课程核心库的类型。课程格式的唯一定义是 contracts/course.schema.json，这里和它保持一致
// （由 test/conformance.test.ts 用同一批样例核对两边判断一致）。

export type Age = "a13" | "a18" | "a40" | "a65";

/** 一次动作的节奏，单位秒。start：从发力（up）开始，还是从下放（down）开始。 */
export interface Tempo {
  start: "up" | "down";
  up: number;
  top?: number;
  down: number;
  bottom?: number;
}

/** 每侧做 reps 次，每做完一侧就换边。按伸出去的腿标记先后。 */
export interface Alternate {
  first: "leftLeg" | "rightLeg";
}

export interface CourseItem {
  exercise: string;
  name: string;
  mode: "reps" | "timed" | "alternating";
  alternate?: Alternate;
  sets?: number;
  reps?: number;
  duration?: number;
  perSide?: boolean;
  tempo?: Tempo;
  rest: number;
  quote: string[];
  /** 动作示意动图的片段号（course export 写，这一级有合适的动图才有；手写课程不用）。 */
  figure?: string;
  /** 培训或器材替代的要领卡，按模板 plans.json 的 cues 导出。讲解文字不进 voice。 */
  cues?: CourseCues;
}

/** 一个动作的要领卡：做法、要点、常见错误、发力（模板原文），breath 是这一项定节奏的那条呼吸节奏原文。 */
export interface CourseCues {
  how: string;
  points: string;
  errors: string;
  force: string;
  breath?: string;
}

export interface SetsBlock {
  kind: "sets";
  items: CourseItem[];
}

export interface CircuitBlock {
  kind: "circuit";
  rounds: number;
  restBetweenRounds?: number;
  items: CourseItem[];
}

export type Block = SetsBlock | CircuitBlock;

export interface CourseSource {
  /** 仅离线导出使用，每次、每部分独立生成。 */
  offlineId?: string;
  product: string;
  templates?: string;
  week: number;
  day?: string;
  /** 由 course export 从训练单导出时写 "yangxia.plans/1"；课程检查按训练单和档案进度逐项核对。 */
  plan?: string;
  /** 第几段（起始期 4 周一段）。 */
  segment?: number;
  /** 段型：标准 / 减量。 */
  type?: string;
  /** 阶段：起始（稳定期在 v4 阶段 3 加）。 */
  phase?: string;
  /** 轮换组这一次做的是哪个：{组名: 动作 ID}。 */
  picks?: Record<string, string>;
  /** 半量课（中断、生病回来的第一次）：组数、轮数减半向上取整，不当加量依据。 */
  half?: true;
  variant?: string;
}

export interface Course {
  /** 长者离线包只带陪护限制。缺失时须家人全程在场。 */
  offlineFamilyRequired?: boolean;
  /** 离线导出的本部分文字项。at 为此前的自动动作数，reason 含位置及用量。 */
  offlineFollow?: { at: number; name: string; reason: string }[];
  /** 在编排器里调整过。随本机方案和 JSON 保存，不能用作加量依据。 */
  edited?: true;
  schema: "yangxia.course/1";
  id: string;
  name: string;
  age: Age;
  source: CourseSource;
  blocks: Block[];
  presentation?: { sequencer?: Partial<PlaybackSettings> } & Record<string, unknown>;
  /** 由 course export 写：档案里本人的播放偏好、呼吸提示的下限。不写病情。阶段 9 培训期再加别的项。 */
  coaching?: Coaching;
}

/** 呼吸提示的下限："pluck" = 领完以后至少响提示音（"全程"也算满足）。 */
export type BreathFloor = "pluck";

export interface ManualAlternate {
  exercise: "shoulder-tap";
  /** 本部分有多少个自动播放的动作排在手动卡之前。 */
  at: number;
  name: string;
  level: number;
  sets: number;
  reps: number;
  rest: number;
  cues: CourseCues;
  quote: string[];
}

export interface ManualStand {
  exercise: "a65-01-sit-to-stand";
  name: string;
  sets: number;
  reps: number;
  rest: number;
  down: number;
  cues: CourseCues;
  quote: string[];
}

export interface Coaching {
  /** 缺省沿用当时的合读。新课按次默认只报数字，显式领读及培训在领呼期间只显示次数。 */
  speech?: "digits" | "separate";
  manualStand?: ManualStand;
  seniorGuide?: { soloAllowed: boolean; balance?: string[] };
  /** 本人掌握停顿和换侧。单独提示，不进入播放时间轴或自动完成组数。 */
  manualAlternate?: ManualAlternate;
  floor?: BreathFloor;
  /** 档案里本人的播放偏好（只记选择）；编排器里优先于本机偏好。培训期的课照模板 breathCue.training 写。 */
  prefs?: Partial<Pick<PlaybackSettings, "breathLead" | "breathAfter" | "countTiming">>;
  /** 按秒数的动作逐项下限（模板 breathCue 的 HOLD_FLOOR）：计时动作领完以后至少响提示音，不管 breathAfter。 */
  timedFloor?: BreathFloor;
  /** 阶段 9：这节课带培训期的内容（培训期那一周，或者用完次数以后保留提示的周）。 */
  training?: true;
  /** 开头（拆了的每部分开头）的呼吸练习：模板原文和秒数。 */
  breathing?: CourseBreathing;
  /** 讲解按每秒几个字留时间（模板 training.explain.charsPerSecond）；reminders 是模板发布了才有的提醒（讲解开头、末尾念、显示）。 */
  explain?: { charsPerSecond: number; reminders?: CourseReminder[] };
  /** 一天拆成几部分时的第几部分（几部分要当天练完，只算一次训练）。 */
  part?: { n: number; of: number };
}

export interface CourseBreathing {
  text: string;
  inhale: number;
  exhale: number;
  count: number;
  posture: string;
  /** 呼吸练习时显示的提醒（模板发布了才有，例如头晕就停）。 */
  reminders?: { id: string; text: string }[];
}

/** 讲解上的提醒（模板原话）：at 是讲解开头（start）还是末尾（end）。 */
export interface CourseReminder {
  id: string;
  at: "start" | "end";
  text: string;
}

/** 编排器怎么播。默认值见 settings.ts 的 DEFAULT_SETTINGS（沿用原版编排器的默认值）。 */
export interface PlaybackSettings {
  bpm: number;
  sound: "woodblock" | "marimba" | "perc";
  preCountdown: boolean;
  lastThreeBoost: boolean;
  /** 每组领几次"呼、吸"：0、1、2……，"all" 是全程。撑住类按开始后的换气点数，组间休息见 timeline.ts。 */
  breathLead: number | "all";
  /** 领完以后：安静，或者在换气的拍响提示音。 */
  breathAfter: "quiet" | "pluck";
  breathVolume: number;
  /** on-up：每次开始时报数（第一拍）；on-rep：每次做完时报数（最后一拍）。 */
  countTiming: "on-rep" | "on-up";
  voiceTimbre: "female" | "male" | "warm";
  voiceEngine: "tts" | "embedded";
  voiceVolume: number;
  voiceBake: boolean;
  music: "groove" | "beat" | "file" | "none";
  musicVolume: number;
  duckDepth: number;
  duckSubBeats: boolean;
  background: "dark" | "green" | "magenta" | "black";
  layout: "overlay" | "center";
  /** 显示动作示意动图（跟练和导出都算）；没写的（旧方案）按开。 */
  motionFigure?: boolean;
}

export interface Issue {
  /** 需要回看某个实际训练周时，用开始日期区分重练。 */
  reviewStart?: string;
  /** 专项意见须覆盖实际加项当时的项目和日期。 */
  addOnIndex?: number;
  /** 同一类复评、换版门禁的具体前提，保留现有 code 供原入口处理。 */
  requirement?: "rescreen" | "changeScreen" | "changeAssessment" | "annual" | "fallReview" | "gap" | "gapScreen" | "restart" | "age" | "agePrereqs";
  level: "error" | "warning";
  path: string;
  message: string;
  /**
   * 给网页、手机端换说法用的稳定代号（message 是写给命令行的，提到文件名、命令）。
   * 有代号的由 presentIssue 换成界面上的说法；没有的照 message 去掉命令行字样。
   */
  code?: string;
}
