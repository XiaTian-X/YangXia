import { useEffect, useRef, useState } from "preact/hooks";
import { referenceCode } from "../../../../../scripts/voice-pack-cli-schema.ts";
import { apiRequest, formatApiError } from "../../lib/api.ts";
import { SCRIPT } from "../voice-review/t022.ts";
import { active, catalog, title, timeout, type Release } from "./registry.ts";

type Long = {
  id: string; mine: boolean; scope: Release["scope"]; status: string;
  scriptId?: string; scriptTitle?: string; timbre?: string; updatedAt: string;
};
type Row = Long & { paired: boolean };
type Voices = { version: string; rows: Row[] };
const base = "/api/admin/voice-pairings";

async function readPairings(short: Release): Promise<Voices> {
  const [long, { pairs }, latest] = await Promise.all([
    apiRequest<{ version: string; releases: Long[] }>("/api/admin/voices", { signal: timeout() }),
    apiRequest<{ pairs: { shortRevision: string; longId: string }[] }>(base, { signal: timeout() }),
    catalog(),
  ]);
  if (!latest.releases.some(r => r.mine && active(r) && r.sourceKind === "recorded" &&
      r.revision === short.revision && r.scope === short.scope)) throw Error("原短口令已不可用。请返回列表核对。");
  return { version: long.version, rows: long.releases.filter(r => r.mine && r.status === "active" && r.scope === short.scope)
    .map(r => ({ ...r, paired: pairs.some(p => p.longId === r.id && p.shortRevision === short.revision) })) };
}

export function Pairing({ short, close }: { short: Release; close: () => void }) {
  const [voices, setVoices] = useState<Voices>();
  const [selected, setSelected] = useState<Row>();
  const [evidence, setEvidence] = useState("");
  const [approved, setApproved] = useState(false);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");
  const lock = useRef(false);

  function choose(item?: Row) {
    setSelected(item);
    setEvidence("");
    setApproved(false);
  }

  async function run(item?: Row) {
    if (lock.current) return;
    lock.current = true;
    setBusy(true);
    setError("");
    setNotice("");
    try {
      if (item && voices) {
        const receipt = await apiRequest<{ ok: boolean }>(base, {
          method: "POST", signal: timeout(), body: {
            longId: item.id, longVersion: voices.version, shortRevision: short.revision,
            action: item.paired ? "remove" : "pair", approved: true, evidence: item.paired ? undefined : evidence,
          },
        });
        if (!receipt?.ok) throw Error("暂未收到回执。");
      }
      const current = await readPairings(short);
      setVoices(current);
      if (item) {
        if (current.version === voices?.version || current.rows.find(r => r.id === item.id)?.paired !== !item.paired) {
          throw Error("最新讲解与本次操作不一致。");
        }
        setNotice(item.paired ? "已取消同声关联，两份录音的授权分别保留。" : "已核对这两个版本的同声关联。");
      }
    } catch (e) {
      setVoices(undefined);
      setError(formatApiError(e) + (item ? " 请先重新核对，勿重复提交。" : ""));
    } finally {
      setBusy(false);
      choose();
      lock.current = false;
    }
  }
  useEffect(() => { void run(); }, []);

  return <div class="stack">
    <div class="row-between">
      <h3 class="h3">{title(short)} · 核对同声</h3>
      <button type="button" class="btn" disabled={busy} onClick={close}>返回短口令</button>
    </div>
    <p>本次仅核对本人录制、同为{short.scope === "self" ? "仅本人" : "家庭范围"}的这两个版本。只有同时获准两份录音的人才能使用。更换录音需要重新核实。</p>
    {busy && <div role="status">正在核对两份录音…</div>}
    {error && <div role="alert" class="banner warn">{error}
      <button type="button" class="btn" onClick={() => void run()}>重新核对同声</button>
    </div>}
    {notice && <div role="status" class="banner ok">{notice}</div>}
    {voices && !voices.rows.length && <p>没有同范围的本人自录讲解。可先返回「当前讲解」添加并发布，合成声音不能借用本人录音关联。</p>}
    {voices?.rows.map(r => <div class="card-soft" key={r.id}>
      <strong>{r.scriptTitle ?? "动作讲解"} · {r.scriptId ?? SCRIPT} · {r.timbre ?? "default"} · {r.paired ? "已核同声" : "未核同声"}</strong>
      <span class="muted">讲解更新于 {new Date(r.updatedAt).toLocaleString("zh-CN")}</span>
      {selected?.id !== r.id ? <div><button type="button" class="btn" disabled={busy} onClick={() => choose(r)}>
        {r.paired ? "取消同声关联" : "核对这份讲解"}
      </button></div> : <fieldset disabled={busy} class="voice-targets">
        {r.paired ? <span>去掉同声标记，保留原授权。选择缺少同声只看文字的人会相应改看文字。</span> : <>
          <label>核听依据编号（1–80 位字母或数字，可含点、短横线、下划线。不要填姓名或路径）
            <input class="input" value={evidence} maxLength={80} onInput={e => { setEvidence(e.currentTarget.value); setApproved(false); }}/>
          </label>
          <label class="check"><input type="checkbox" checked={approved} onChange={() => setApproved(!approved)}/>
            我已确认两份都是我本人的真实录音，核对了全部角色、数字、领呼、整句、拼读和讲解前后衔接，确为同一声音。
          </label>
        </>}
        <div class="row">
          <button type="button" class="btn" onClick={() => choose()}>放弃修改</button>
          <button type="button" class="btn primary" disabled={!r.paired && (!approved || !referenceCode.test(evidence))}
            onClick={() => void run(r)}>{r.paired ? "确认取消关联" : "确认关联这两个版本"}</button>
        </div>
      </fieldset>}
    </div>)}
  </div>;
}
