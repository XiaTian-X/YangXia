import { useState } from "preact/hooks";
import { sourceStatements } from "../../../../../scripts/voice-pack-cli-schema.ts";
import { useReviewPlayer } from "../voice-review/useReviewPlayer.ts";
import { audience, compare, scopeOf, seriesLabel, targetName, title, type Catalog, type Choice, type Draft,
  type Expectation, type Prior } from "./registry.ts";
import type { SitePack } from "./site-pack.ts";

const toggle = (list: string[], id: string) => list.includes(id) ? list.filter(item => item !== id) : [...list, id];
const policies = { keep: "保留旧版，新旧并存", stop: "停止旧版新开练，已开练按原期限", revoke: "撤回旧版，手机收到后立即停用" };
export const term = (value: string) => value === "until-revoked" ? "至撤回" : new Date(value).toLocaleString("zh-CN") + "（本地时间）";
export const source = (kind: keyof typeof sourceStatements) => kind === "recorded" ? "本人录制" : "合成声音";

function Listen({ pack }: { pack: SitePack }) {
  const [clip, setClip] = useState(0);
  const { play, stop, progress, error } = useReviewPlayer();
  return <div class="stack">
    <div class="row">
      <select class="input" aria-label="选择短口令试听" value={clip}
        onChange={e => { stop(); setClip(Number(e.currentTarget.value)); }}>
        {pack.clips.map((item, i) => <option key={i} value={i}>{item.label}</option>)}
      </select>
      <button type="button" class="btn" onClick={() => {
        if (progress) stop();
        else void play(pack, clip, () => {}, { rate: 22050, ...pack.clips[clip] });
      }}>{progress ? "停止试听" : "本机试听"}</button>
    </div>
    {error && <div role="alert">{error}</div>}
    <div class="muted">可抽听短词和整句。仍须根据原件核对全部角色、读音和实际衔接。</div>
  </div>;
}

type Props = {
  state: Catalog; draft: Draft; busy: boolean; expected?: Expectation;
  cancel: (id?: string) => void; startScope: (releaseId: string) => void;
  preview: (choice: Choice) => void; confirm: () => void; revise: () => void;
};

export function PackEditor(props: Props) {
  const { draft, state, expected, busy } = props;
  const file = draft.pack?.sheet;
  const match = file && compare(state, file);
  const [rollback, setRollback] = useState(false);
  const existing = match?.existing;
  const previous = match?.previous;
  const duplicate = !!existing && !rollback;
  const scope = draft.release?.scope ?? scopeOf(file!);
  const [targets, setTargets] = useState<string[]>(draft.release?.targets ?? existing?.targets ?? []);
  const [renew, setRenew] = useState<string[]>([]);
  const [prior, setPrior] = useState<Prior>("keep");
  const [approved, setApproved] = useState(false);
  const [predecessor, setPredecessor] = useState(false);
  const current = draft.release ?? (duplicate ? existing : undefined);
  const checked = draft.release ?? file!;
  const family = scope === "family";
  const canSelect = !family || targets.length > 0;
  const label = (id: string) => targetName(state, id);
  const removed = current?.targets.filter(id => !targets.includes(id)) ?? [];
  const added = targets.filter(id => !current?.targets.includes(id));
  const old = !current && previous;
  const series = current ?? previous;
  const locked = busy || !!expected;
  const choices = { scope, targets, renew, prior, previous, current,
    seriesId: match?.seriesId, rollback: rollback ? existing : undefined };

  if (file && state.releases.some(r => r.mine && r.blocked && r.scope === scope && r.contentId === file.contentId)) {
    return <div class="banner warn" role="alert">
      这份内容已在本范围永久停用。换名、改版次或重新打包不能恢复，请另制新内容并核实使用依据。
      <button type="button" class="btn" onClick={() => props.cancel()}>返回短口令</button>
    </div>;
  }

  return <div class="stack">
    <div class="row-between">
      <h3 class="h3">{duplicate ? "本机比对找到已有版本" : draft.release ? "单独调整使用范围" :
        rollback ? "用旧内容发布新版" : match?.seriesId ? "同一系列的新版本" : "可新增短口令"}</h3>
      <button type="button" disabled={busy} class="btn" onClick={() => props.cancel()}>暂不修改</button>
    </div>
    <div class="card-soft">
      <strong>{current ? title(current) : checked.timbre === "female" ? "女声" : "男声"} · {source(checked.sourceKind)}
        {draft.pack && " · 27 条短词、" + (draft.pack.clips.length - 27) + " 条整句"}</strong>
      {series && <span>{seriesLabel(state, series)}</span>}
      <span>站点依据 {checked.sourceRef} · {family ? "指定家庭成员和设备" : "仅本人"} · {term(checked.validUntil!)}</span>
      {checked.supersedes && <span>对应的内置前代编号 <code>{checked.supersedes}</code></span>}
      {file && !file.supersedes && <span class="muted">未指定内置前代。与手机已有的不同声音并列，不自动替换。</span>}
      {draft.pack && !locked && <Listen pack={draft.pack} />}
      {current && <span>当前对象 · {audience(state, scope, current.targets)}</span>}
      {duplicate && <div class="banner info">
        <span>{draft.pack!.clips.length} 条人声内容相同，来源、用途及核定期限不变。无需再次上传，音频上传量 0 B。</span>
        <div class="row">
          <button type="button" class="btn" disabled={busy} onClick={() => props.cancel(existing.id)}>查看已有版本</button>
          <button type="button" class="btn" disabled={busy} onClick={() => props.startScope(existing.id)}>单独调整使用范围</button>
        </div>
      </div>}
      {match?.canRollback && <label class="check">
        <input type="checkbox" disabled={locked} checked={rollback} onChange={() => {
          setRollback(!rollback); setTargets(rollback ? existing!.targets : []); setPrior("keep");
          setRenew([]); setApproved(false); setPredecessor(false);
        }}/>
        已核实原文件，另将第 {existing!.releaseSeq} 版内容作为新版重新发布。原索引和压缩文件均须一致，重新打包的副本不适用。请重新选人。
      </label>}
    </div>
    {!duplicate && <fieldset disabled={locked} class="voice-targets">
      <legend>谁可以用这版口令？</legend>
      {family ? <>
        <span>只覆盖选中的现有对象。独立档案、代管成人和扫码设备分别授权，重新扫码后需重选。</span>
        {state.options.map(o => <label class="check" key={o.id}>
          <input type="checkbox" checked={targets.includes(o.id)} onChange={() => {
            setTargets(toggle(targets, o.id)); setRenew(renew.filter(id => id !== o.id)); setApproved(false);
          }}/>
          {o.label} · {{ account: "账号下的本人档案", managed: "代管成人", device: "扫码设备" }[o.kind]}
        </label>)}
        {!state.options.length && <span>还没有可用对象。请先在系统管理核对家庭账号和已绑定设备。</span>}
        {!targets.length && !!state.options.length && <span>请至少选择一个账号或设备。</span>}
      </> : <span>仅本人账号下现有的本人独立档案，不包括扫码设备。</span>}
      {draft.release && (family ? targets.filter(id => current!.targets.includes(id)) : ["self"]).map(id =>
        <label key={id} class="check">
          <input type="checkbox" checked={renew.includes(id)} onChange={() => { setRenew(toggle(renew, id)); setApproved(false); }}/>
          重新授权给{label(id)}，包括目前新增或重新关联的适用档案
        </label>)}
    </fieldset>}
    {old && <fieldset class="voice-targets" disabled={locked}>
      <legend>{title(old)} 怎么处理？</legend>
      <span>原对象 · {audience(state, scope, old.targets)}。只处理这一版，其他版本保持原样。</span>
      {(Object.keys(policies) as Prior[]).map(value => <label key={value} class="check">
        <input type="radio" name="prior" value={value} checked={prior === value}
          onChange={() => { setPrior(value); setApproved(false); }}/>
        {policies[value]}
      </label>)}
    </fieldset>}
    {canSelect && <div class="stack">
      <strong>本次对象 · {audience(state, scope, targets)}</strong>
      {!!added.length && <span>将加入 · {added.map(label).join("、")}</span>}
      {!!removed.length && <span class="banner warn">将移出 · {removed.map(label).join("、")}。手机收到更新或原授权到期后停用。</span>}
      {!!renew.length && <span>将重新授权 · {renew.map(label).join("、")}</span>}
      {current && family && <span class="muted">若有失效账号或已解绑设备，更新范围时会移除，本次只保留上列对象。</span>}
      {!duplicate && <span>手机需主动选用，最长离线 7 天。撤回后，断网手机要等联网核对或到期才会停用。另存的文件无法收回。不会更改讲解。</span>}
      <span class="muted">站点 · {location.host}。请核对当前站点与授权依据一致。</span>
      {file?.supersedes && <label class="check">
        <input type="checkbox" checked={predecessor} disabled={locked} onChange={() => setPredecessor(!predecessor)}/>
        我已核对前代的实际身份、音色、用途和兼容性，获准提交上面的前代编号。
      </label>}
      <label class="check">
        <input type="checkbox" checked={approved} disabled={locked} onChange={() => setApproved(!approved)}/>
        {sourceStatements[checked.sourceKind]}我已核对所有角色、实际读音和本次对象，同意先发送依据编号、摘要和对象核对差异。
      </label>
      {!expected ? <div><button type="button" class="btn primary" disabled={busy || !approved || !!file?.supersedes && !predecessor}
        onClick={() => props.preview(choices)}>核对差异</button></div> :
        <div class="banner warn">
          <strong>{expected.preview.action === "scope" ? "只调整上面的使用范围，音频上传量 0 B。" :
            "确认上传本站候选的索引和压缩声音？合计 " + draft.pack!.data.size.toLocaleString("zh-CN") + " 字节。"}</strong>
          {old && <span>{title(old)} · {policies[prior]}</span>}
          <div class="row">
            <button type="button" class="btn" disabled={busy} onClick={() => { setApproved(false); props.revise(); }}>返回修改</button>
            <button type="button" class="btn primary" disabled={busy} onClick={props.confirm}>
              {expected.preview.action === "scope" ? "确认更新范围" : "授权并发布短口令"}
            </button>
          </div>
        </div>}
    </div>}
  </div>;
}
