// 告知全文 + 确认的勾（S1c 设计稿"滚到底才能勾"）：没看到底之前勾不了；告知换了（版本变了）重新看。
import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import type { ComponentChildren } from "preact";
import type { ConsentNotice } from "../types.ts";
import { MarkdownView } from "./MarkdownView.tsx";
import { legacyEmergencyWarning } from "../lib/emergency.ts";

/** 健康信息告知是一行一条的文字（"- "开头的是清单，其余一行一段，冒号前面加粗）；安全须知是成品原文，照 Markdown 显示。 */
export function NoticeText({ notice }: { notice: ConsentNotice }) {
  if (notice.kind === "风险告知") return <MarkdownView content={notice.text} />;
  const out: ComponentChildren[] = [];
  let list: string[] = [];
  const flush = () => {
    if (list.length) out.push(<ul key={out.length}>{list.map((x) => <li key={x}>{x}</li>)}</ul>);
    list = [];
  };
  for (const line of notice.text.split("\n")) {
    const item = /^\s*- (.*)$/.exec(line);
    if (item) {
      list.push(item[1]);
      continue;
    }
    flush();
    if (!line.trim()) continue;
    const label = /^([^：]{2,14}：)(.+)$/.exec(line);
    out.push(<p key={out.length}>{label ? <><strong>{label[1]}</strong>{label[2]}</> : line}</p>);
  }
  flush();
  return <div class="md-view">{out}</div>;
}

export function ConsentReader({ notice, checked, onChange, label, hint, big, readOnly, disabled }: {
  notice: ConsentNotice;
  checked: boolean;
  onChange: (v: boolean) => void;
  label: string;
  /** 看到底以后、勾旁边的一句（记成谁、在哪确认）。 */
  hint: string;
  /** 65 岁以上：字大一号。 */
  big?: boolean;
  /** 只是再看一遍：没有勾。 */
  readOnly?: boolean;
  disabled?: boolean;
}) {
  const box = useRef<HTMLDivElement>(null);
  const tail = useRef<HTMLSpanElement>(null);
  // 已经勾过的（回头再看）算看完了；告知真的换了才重来
  const [end, setEnd] = useState(checked);
  const key = `${notice.kind}|${notice.audience}|${notice.scope}|${notice.version}`;
  const last = useRef(key);
  const look = () => {
    const el = box.current;
    if (el && el.scrollTop + el.clientHeight >= el.scrollHeight - 8) setEnd(true);
  };
  useLayoutEffect(() => {
    if (last.current === key) return;
    last.current = key;
    setEnd(false);
    if (box.current) box.current.scrollTop = 0;
  }, [key]);
  // 结尾那一行进了视野就算看到底：短到不用滚的、窗口变大的、读屏一行行读下来的都算
  useEffect(() => {
    if (end || !box.current || !tail.current) return;
    const ob = new IntersectionObserver((es) => { if (es.some((e) => e.isIntersecting)) setEnd(true); }, { root: box.current });
    ob.observe(tail.current);
    return () => ob.disconnect();
  }, [key, end]);
  const helpId = `consent-help-${notice.kind}-${notice.audience}-${notice.scope}`;
  const obsolete = notice.kind === "风险告知" && !!legacyEmergencyWarning(notice.text);
  const title = notice.kind === "健康信息" ? "健康信息告知全文" : notice.scope === "菜单" ? "菜单的安全须知全文" : "安全须知全文";
  return (
    <div class="stack" style={{ gap: "14px" }}>
      <div class="consent-box">
        <div ref={box} class={`consent-text ${big ? "big" : ""}`} tabIndex={0} role="region" aria-label={title} onScroll={look}>
          <NoticeText notice={notice} />
          <span ref={tail} class="consent-tail">（告知到这里结束）</span>
        </div>
        {!end && !readOnly && !obsolete && <div class="consent-more" id={helpId}>请读到末尾，再亲自确认</div>}
      </div>
      {obsolete && !readOnly && <div class="banner warn" role="alert">这份旧版须知仅供查阅。请家庭部署人更新配套模板，再刷新网页，阅读新版后亲自确认。</div>}
      {!readOnly && !obsolete && <label class={`consent-check ${end ? (checked ? "on" : "") : "off"}`}>
        <input type="checkbox" checked={checked && end} disabled={!end || disabled} aria-describedby={end ? undefined : helpId} onChange={(e) => onChange((e.target as HTMLInputElement).checked)} />
        <span class="stack" style={{ gap: "2px" }}>
          <strong>{label}</strong>
          {end && <span class="muted">{hint}</span>}
        </span>
      </label>}
    </div>
  );
}
