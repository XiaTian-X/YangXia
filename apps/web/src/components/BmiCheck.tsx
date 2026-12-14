// "重度肥胖"这类按 BMI 推出来的条件：请使用者报身高、体重，在浏览器里当场算，只把"是 / 否"交给服务端。
// 身高体重只在这一页的输入框里，不进请求、不存档案、不进网址。
import { useState } from "preact/hooks";
import { bmiOf } from "@yangxia/course-core";

export function BmiCheck({ line, idPrefix, onResult, preview, onReset }: {
  /** BMI 到了这个数算"是"（规则层给的）。 */
  line: number;
  idPrefix: string;
  onResult: (atLeast: boolean) => void;
  /** 初筛只展示本地结果，由本人独立选择原题答案。 */
  preview?: boolean;
  onReset?: () => void;
}) {
  const [h, setH] = useState("");
  const [w, setW] = useState("");
  const [bmi, setBmi] = useState<number | null>(null);
  const hn = Number(h);
  const wn = Number(w);
  const ok = h !== "" && w !== "" && hn >= 100 && hn <= 230 && wn >= 25 && wn <= 300;
  const reset = () => {
    setBmi(null);
    if (bmi !== null) onReset?.();
  };
  const calc = () => {
    if (!ok) return;
    const v = bmiOf({ weight: wn, height: hn });
    if (v === null) return;
    setBmi(v);
    onResult(v >= line);
  };
  return (
    <div class="stack" style={{ gap: "8px", marginTop: "10px" }}>
      <div class="muted">{preview ? "只在本页计算，身高和体重不上传、不保存。请本人选择上面的答案。" : '不知道的可以当场算：填身高、体重，算出来只记"是 / 否"，身高体重不保存、不发给服务器'}</div>
      <div class="row" style={{ gap: "12px", alignItems: "flex-end" }}>
        <label class="field2" for={`${idPrefix}-h`} style={{ width: "140px" }}>
          身高（厘米）
          <input id={`${idPrefix}-h`} type="number" inputMode="decimal" min={100} max={230} autoComplete="off" value={h}
            onInput={(e) => { setH(e.currentTarget.value); reset(); }} />
        </label>
        <label class="field2" for={`${idPrefix}-w`} style={{ width: "140px" }}>
          体重（公斤）
          <input id={`${idPrefix}-w`} type="number" inputMode="decimal" min={25} max={300} autoComplete="off" value={w}
            onInput={(e) => { setW(e.currentTarget.value); reset(); }} />
        </label>
        <button type="button" class="btn" disabled={!ok} onClick={calc}>算一下</button>
        {preview && <button type="button" class="btn" onClick={() => { setH(""); setW(""); reset(); }}>清空</button>}
      </div>
      {!ok && (h || w) && <div class="muted">请核对单位。身高填写 100–230 厘米，体重填写 25–300 公斤。</div>}
      {bmi !== null && (
        <div class="notice plain" role="status">
          BMI 约 {bmi}，{bmi >= line ? `到了 ${line}` : `不到 ${line}`}
          {preview ? "。请核对后自行选择答案。" : bmi >= line ? '，记"是"' : '，记"否"'}
        </div>
      )}
    </div>
  );
}
