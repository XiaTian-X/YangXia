// 编辑试听稿。窗口只约束录音，句尾到下个提示之间留给听者。
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { MISSING_HINT, templatesDir } from "../templates-path.mjs";

export const notice = "未经专业审核，不是医学建议，不能替代医生的判断";
export const product = "18-39岁-居家版.md";
export function chapter() {
  const dir = templatesDir();
  if (!dir) throw Error(MISSING_HINT);
  const text = readFileSync(join(dir, "dist", product), "utf8").replaceAll("\r\n", "\n");
  const section = text.split("## 三、冥想与精神放松\n")[1]?.split("\n## 四、")[0].trim();
  if (!section || createHash("sha256").update(section).digest("hex") !==
      "ee8d3c48112826f224c91596ef3719e764ffbf013905062544aae657fda8da97") {
    throw Error("成人居家版第三章已变更或缺失，请先核对原文、时长、提示和停练条件。");
  }
  return section;
}

type Line = [start: number, limit: number, text: string];
export type Score = {
  id: string; title: string; seconds: number; rate: number;
  setting: string; music: string; lines: Line[];
};

const opening: Line = [1, 9, notice + "。"];
const stop: Line = [11, 7, "如果感到不舒服，就停下来。"];
export const breathStart = 50;
export const breathSeconds = 180;
export const breathMarks = Array.from({ length: breathSeconds / 10 }, (_, i) => {
  const start = breathStart + i * 10;
  return [{ start, direction: "inhale" }, { start: start + 4, direction: "exhale" }] as const;
}).flat();

export const scanLines = [
  "从左脚趾开始。留意一下，那里是温的，还是凉的。",
  "左脚掌。把注意力放在脚掌上。",
  "左脚踝。呼气的时候，想象这里慢慢松开。",
  "左边的小腿。感觉它和床面接触的地方。",
  "左膝盖。没有特别的感觉，也可以。",
  "左边的大腿。留意它的重量。",
  "换到右脚，从右脚趾开始。",
  "右脚掌。感受这里的温度。",
  "右脚踝。呼气时，想象它松开。",
  "右边的小腿。留意床面托住它的感觉。",
  "右膝盖。只要注意到这里，就可以了。",
  "右边的大腿。感受它落在床上的重量。",
  "臀部。留意身体和床面接触的地方。",
  "腰。这里，是什么感觉？",
  "后背。留意床面，轻轻托住后背。",
  "胸口。只是留意这里的感觉。",
  "手指。感受一下指尖的温度。",
  "手臂。留意它们的重量。",
  "肩膀。呼气时，想象双肩慢慢松开。",
  "脖子。留意这里的感觉。",
  "下巴。想象它轻轻松开。",
  "脸。感受脸上的温度。",
  "头顶。让注意力在这里，停一会儿。",
];

export const scores: Score[] = [
  {
    id: "morning", title: "晨间呼吸锚定", seconds: breathStart + breathSeconds + 10, rate: 143,
    setting: "第 2 周晨间。准备 50 秒，正式练习 3 分钟，收尾 10 秒。语气清楚、轻快，不替听者计数。",
    music: "柔和的长音和稀疏的琴音。练习中用短促的上行、下行音提示吸气、呼气，音乐不打拍。",
    lines: [
      opening, stop,
      [19, 7, "坐在椅子上，坐直。脚踩地，手放在腿上。"],
      [26, 6, "闭上眼睛，或半闭双眼，看向前下方。"],
      [32, 7, "声音往上，用鼻子吸气四秒。往下，呼气六秒。"],
      [39, 6, "一吸一呼，心里记一次。到十，再从一开始。"],
      [45, 4, "走神了，也从一开始。"],
      [231, 7, "三分钟到了。把注意力带回房间，早安。"],
    ],
  },
  {
    id: "journal", title: "睡前三行日记", seconds: 180, rate: 132,
    setting: "睡前放松备选。用纸笔，不朗读答案。三行之间留出书写的时间。",
    music: "钢琴独奏。第一行轻轻起笔，第二行留白，第三行回到暖和的和声，合本后尾音自然消失。",
    lines: [
      opening,
      [12, 8, "翻开本子。睡前的这三分钟，留给自己。"],
      [23, 10, "第一行，今天有哪件事还算顺利？很小的事，也可以写下来。"],
      [65, 10, "第二行，今天有哪件事不太顺利？写到这里，就够了。"],
      [115, 11, "第三行，明天最重要的一件事，是什么？把它留在纸上。"],
      [165, 10, "写好了，就合上本子。今天到这里。晚安。"],
    ],
  },
  {
    id: "scan", title: "睡前身体扫描", seconds: 600, rate: 125,
    setting: "第 4 周睡前。先留 1 分钟准备，依次经过 23 个部位，每处 20 秒。最后 80 秒不再说话。",
    music: "柔和的持续弦乐，轻声、无鼓点。全程平缓衔接，最后逐渐淡出，不用铃声叫醒听者。",
    lines: [
      opening, stop,
      [21, 9, "平躺下来。这一会儿，只需要留意身体的感觉。"],
      [32, 11, "想象有一束柔和的光。你的注意力，跟着它，慢慢移动。"],
      [44, 12, "也许能感觉到温度，或是压力。也许什么都没有。都可以。"],
      ...scanLines.map((text, i): Line => [60 + i * 20, 11, text]),
    ],
  },
];

// 文件名带口播内容摘要。修改文案后，旧文件不能冒充本句。
export function parts(score: Score) {
  return score.lines.map(([start, limit, text], i) => {
    const hash = createHash("sha256").update(text).digest("hex").slice(0, 8);
    return { start, limit, text, file: `${score.id}-${String(i + 1).padStart(2, "0")}-${hash}.wav` };
  });
}
