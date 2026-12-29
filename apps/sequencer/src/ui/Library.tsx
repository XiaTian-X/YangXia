// 方案库：课程 + 设置存在这个浏览器里（localStorage，只在本机、只给自己看）；也可以导出、导入课程 JSON。
import { validateCourse, type Course, type PlaybackSettings } from "@yangxia/course-core";
import { useEffect, useRef, useState } from "preact/hooks";
import { courseDisplay } from "../live/course-display.ts";

const KEY = "yangxia.sequencer.schemes";

export interface Scheme {
  name: string;
  savedAt: string;
  course: Course;
  settings: PlaybackSettings;
  explicitLead?: boolean;
}

interface LibraryState {
  raw: string | null;
  list: Scheme[];
  error?: string;
}

// 兼容旧设置，仍由载入流程归一化。遇到读不全的库可查看其余条目，禁止写回残缺列表。
function load(): LibraryState {
  try {
    const raw = localStorage.getItem(KEY);
    const entries: unknown = raw === null ? [] : JSON.parse(raw);
    if (Array.isArray(entries)) {
      const list = entries.filter((s): s is Scheme => typeof s?.name === "string" &&
        typeof s.savedAt === "string" && Number.isFinite(Date.parse(s.savedAt)) &&
        s.settings && typeof s.settings === "object" && !Array.isArray(s.settings) &&
        validateCourse(s.course).course !== null);
      return { raw, list, error: list.length === entries.length ? undefined : "有些方案读取不完整，只显示能读取的方案。" };
    }
  } catch {
    // 读取被禁止或原数据格式损坏，不能按空库处理。
  }
  return { raw: null, list: [], error: "暂时无法读取本机方案库。" };
}

interface Props {
  course: Course | null;
  settings: PlaybackSettings;
  explicitLead?: boolean;
  onLoad: (s: Scheme, onRejected: (reason: string) => void) => void;
  onExportCourse: () => void;
}

export function Library({ course, settings, explicitLead, onLoad, onExportCourse }: Props) {
  const [library, setLibrary] = useState(load);
  const [msg, setMsg] = useState<{ text: string; warning?: boolean; rejected?: Scheme }>();
  const failure = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (msg?.rejected) failure.current?.scrollIntoView({ block: "nearest" });
  }, [msg]);
  const { list, error } = library;
  const update = (remove?: Scheme) => {
    if (error) return;
    try {
      if (localStorage.getItem(KEY) !== library.raw) {
        setLibrary(load());
        setMsg({ text: "本机方案库有变化，请核对最新列表后再操作。", warning: true });
        return;
      }
      let next: Scheme[];
      if (remove) {
        next = list.filter(s => s !== remove);
      } else {
        if (!course) return;
        // 同名、同编号的课仍可能来自不同批次。只有课程原件与设置完全相同才无需另存。
        const content = JSON.stringify([course, settings, explicitLead]);
        if (list.some(s => JSON.stringify([s.course, s.settings, s.explicitLead]) === content)) {
          setMsg({ text: "这份课程和设置已保存在本机。" });
          return;
        }
        next = [{ name: course.name, savedAt: new Date().toISOString(), course, settings, explicitLead }, ...list];
      }
      const raw = JSON.stringify(next);
      localStorage.setItem(KEY, raw);
      setLibrary({ raw, list: next });
      setMsg({ text: remove ? "已删除所选方案。" : "已保存到本机。" });
    } catch {
      setMsg({ text: remove ? "未能删除，原方案仍保留。" : "未能保存到本机，可改用「导出课程 JSON」。", warning: true });
    }
  };
  return (
    <div>
      <div class="row" style={{ marginBottom: 10 }}>
        <button class="btn small" disabled={!course || !!error} onClick={() => update()}>保存到本机</button>
        <button class="btn small" disabled={!course} onClick={onExportCourse}>导出课程 JSON</button>
      </div>
      {error && <div class="issue warning" role="alert">
        {error}已暂停保存和删除。
        <button class="btn small" onClick={() => { setLibrary(load()); setMsg(undefined); }}>重新读取方案库</button>
      </div>}
      {msg && !msg.rejected && <div role="status" class={msg.warning ? "issue warning" : "note"}>{msg.text}</div>}
      {!error && list.length === 0 && <p class="note">还没有保存的方案。</p>}
      {list.map((s, i) => {
        const { title, details, hasOrigin } = courseDisplay(s.course);
        const { product, segment, week } = s.course.source;
        const n = list.length - i;
        const description = "scheme-" + n;
        return (
          <div class="scheme" key={s.savedAt + "/" + n} style={{ flexWrap: "wrap" }}>
            <div id={description} style={{ flex: "1 1 12rem", minWidth: 0, overflowWrap: "anywhere" }}>
              <strong>{title}</strong>
              {hasOrigin && <div class="note">{[product, segment && `第 ${segment} 段`, `第 ${week} 周`].filter(Boolean).join(" · ")}</div>}
              {details && <div class="note">{details}</div>}
              {s.course.edited && <div class="issue warning">已手动修改</div>}
              <div class="note">本机方案 {n} · {new Date(s.savedAt).toLocaleString("zh-CN")}</div>
            </div>
            <div class="row">
              <button class="btn small" aria-describedby={description}
                onClick={() => onLoad(s, text => setMsg({ text, rejected: s }))}>载入</button>
              <button class="btn small danger" aria-describedby={description} disabled={!!error} onClick={() => update(s)}>删除</button>
            </div>
            {msg?.rejected === s && <div ref={failure} role="alert" class="issue warning" style={{ flexBasis: "100%", overflowWrap: "anywhere" }}>
              未载入该方案。{msg.text}
              {course ? `仍保留原课「${courseDisplay(course).label}」，导出的是原课。` : "当前没有载入课程。"}
            </div>}
          </div>
        );
      })}
    </div>
  );
}
