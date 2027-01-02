import { useEffect, useRef, useState } from "preact/hooks";
import { referenceCode } from "../../../../../scripts/voice-pack-cli-schema.ts";
import { ApiError, formatApiError } from "../../lib/api.ts";
import { blockContent, canBlock, catalog, confirmedBlock, seriesLabel, title,
  type BlockReason, type Catalog, type Release } from "./registry.ts";

const reasons = { pronunciation: "发音有误", rights: "授权失效" };
type Props = { state: Catalog; item: Release; close: (reload: boolean) => void; done: (value: Catalog) => void };

export function BlockContent({ state, item, close, done }: Props) {
  const [step, setStep] = useState<"review" | "confirm" | "read" | "stale">("review");
  const [reason, setReason] = useState<BlockReason>();
  const [evidence, setEvidence] = useState("");
  const [approved, setApproved] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const heading = useRef<HTMLHeadingElement>(null);
  const locked = useRef(false);
  useEffect(() => { heading.current?.focus(); }, [step]);
  const family = item.scope === "family";
  const scope = family ? "本站家庭范围" : "仅本人范围";
  const ready = !!reason && referenceCode.test(evidence) && approved && canBlock(item);

  async function submit() {
    if (locked.current || (step !== "confirm" && step !== "read") || !reason || !ready) return;
    locked.current = true;
    setBusy(true);
    setError("");
    try {
      if (step === "confirm") {
        // 请求一经发出只查目录。浏览器失去响应不能说明操作是否已经生效。
        setStep("read");
        try {
          await blockContent(item.id, state.version, reason, evidence);
        } catch (e) {
          if (e instanceof ApiError && e.status >= 400 && e.status < 500 && e.status !== 408) {
            setStep("stale");
            setError(formatApiError(e) + " 请返回目录重新核对版本和影响范围。");
            return;
          }
        }
      }
      const fresh = await catalog();
      if (confirmedBlock(fresh, state.version, item)) done(fresh);
      else setError("还不能确认这份内容已停用。请先查最新状态，勿重复提交。");
    } catch {
      setError("未能读取最新目录。请联网后核对停用结果，勿重复提交。");
    } finally {
      setBusy(false);
      locked.current = false;
    }
  }

  return <div class="stack">
    <h3 class="h2" tabIndex={-1} ref={heading}>{step === "review" ? "核对相同内容" :
      step === "confirm" ? "确认永久停用相同内容？" : step === "read" ? "停用结果待核对" : "需要重新核对"}</h3>
    <div class="card-soft">
      <strong>{title(item)} · {seriesLabel(state, item)} · 修订 {item.revision.slice(0, 10)}</strong>
      <span>站点 · {location.host} · {scope}</span>
      <span>当前目录可见 {item.blockCount} 个相同内容版本，含本版。版本数量不代表手机数量。</span>
    </div>
    <div class="banner warn">
      <strong>{family ? "将影响本站家庭范围的相同内容，包括其他管理员发布的版本。" :
        "将停用你发布在仅本人范围的相同内容，家庭版本的授权记录不变。"}</strong>
      <span>按整包人声匹配，换名或重新打包无法恢复。后续需另制新内容并重新核实依据。</span>
      <span>本范围内曾获授权的档案或设备也可能收到停用通知。收到后将停用相同内容，包括内置口令和其他途径获得的相同声音。</span>
      <span>无法远程删除安装包。断网或旧版手机可能仍能播放。</span>
    </div>
    {step === "review" && <>
      <p>{item.status === "revoked" ? "这版已单独撤回。如无需停用其他相同内容，请直接返回。" :
        "只想撤回这一个版本的授权，请返回短口令列表，选择该版的「撤回短口令」。"}</p>
      <fieldset class="voice-targets">
        <legend>为什么要永久停用？</legend>
        {(Object.keys(reasons) as BlockReason[]).map(value => <label class="check" key={value}>
          <input type="radio" name="block-reason" checked={reason === value} onChange={() => {
            setReason(value); setApproved(false);
          }}/>{reasons[value]}
        </label>)}
        <label>核实依据编号（1–80 位，以字母或数字开头，可含点、短横线、下划线。不要填姓名、路径或凭据）
          <input class="input" value={evidence} onInput={e => { setEvidence(e.currentTarget.value); setApproved(false); }}/>
        </label>
        {evidence && !referenceCode.test(evidence) && <span role="alert">请核对依据编号的长度和格式。</span>}
        <label class="check"><input type="checkbox" checked={approved} disabled={!reason || !referenceCode.test(evidence)}
          onChange={() => setApproved(!approved)}/>我已核实依据和影响范围，了解相同内容无法直接恢复。</label>
      </fieldset>
      <div class="row">
        <button type="button" class="btn" onClick={() => close(false)}>返回短口令</button>
        <button type="button" class="btn" disabled={!ready} onClick={() => setStep("confirm")}>核对停用决定</button>
      </div>
    </>}
    {step === "confirm" && reason && <>
      <strong>{scope} · {reasons[reason]} · 依据编号 {evidence}</strong>
      <div class="row">
        <button type="button" class="btn" disabled={busy} onClick={() => { setApproved(false); setStep("review"); }}>返回修改</button>
        <button type="button" class="btn danger" disabled={busy || !ready} onClick={() => void submit()}>确认永久停用</button>
      </div>
    </>}
    {busy && <div role="status">正在核对停用结果…</div>}
    {error && <div class="banner warn" role="alert">{error}</div>}
    {(step === "read" || step === "stale") && !busy && <div class="row">
      {step === "read" && <button type="button" class="btn" onClick={() => void submit()}>只查停用结果</button>}
      <button type="button" class="btn" onClick={() => close(true)}>返回并刷新目录</button>
    </div>}
  </div>;
}
