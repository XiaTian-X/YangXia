import { useRef, useState } from "preact/hooks";
import { ApiError, apiRequest, formatApiError } from "../lib/api.ts";
import { LocalVoiceReview } from "./voice-review/LocalVoiceReview.tsx";
import { VoicePackAdmin } from "./voice-packs/VoicePackAdmin.tsx";
import { VoiceReview } from "./VoiceReview.tsx";
import { SCRIPT, SECONDS } from "./voice-review/t022.ts";
import { DECLARATION_TEXT } from "../types.ts";

type Scope = "self" | "family";
type Release = {
  id: string; scope: Scope; status: "active" | "stopped" | "revoked";
  mine: boolean; targets: string[]; updatedAt: string;
  scriptId?: string; scriptTitle?: string; scopeNote?: string; totalSeconds?: number; timbre?: string;
};
type State = {
  version: string; restored: boolean; defaultTimbre?: string; releases: Release[];
  options: { kind: "account" | "managed" | "device"; id: string; label: string }[];
};
type Change = "stop" | "revoke" | "delete";
type Edit = { release?: Release; mode: "recording" | "scope" };
type Receipt = { ok: boolean; version?: string; releaseId?: string };
type Result = { message: string; matches: (fresh: State) => boolean };
const base = "/api/admin/voices";
const descriptions = {
  stop: ["停止作为默认", "手机收到更新后，新开练的课不再使用这份录音。已经开始的课可以在原授权内播完。要立即停发并清除，请选「撤回授权」。"],
  revoke: ["撤回授权", "停止下发和续期。手机收到撤回后会停播并清除这份录音。断网设备可能继续播放至原期限，最长 7 天。另存的文件无法收回。课程和练习记录保留。"],
  delete: ["删除播放副本", "删除服务器上的这份录音，删除后无法找回。你自己保管的分段和试听稿不受影响。"],
};
const toggle = (items: string[], id: string) => items.includes(id) ? items.filter(x => x !== id) : items.concat(id);
const timeout = () => AbortSignal.timeout(30000);
const script = (r?: Release) => r?.scriptId ?? SCRIPT;
const timbre = (r?: Release) => r?.timbre ?? "default";
const voice = (r?: Release) => `${r?.scriptTitle ?? (script(r) === SCRIPT ? "徒手深蹲" : "动作讲解")} · ${script(r)} · 音色 ${timbre(r)}`;
const sameSlot = (r: Release, source?: Release) => script(r) === script(source) && timbre(r) === timbre(source);

async function upload(previewId: string, wav: Blob): Promise<Receipt> {
  try {
    const receipt = await apiRequest<Receipt>(base + "/publish", {
      method: "POST", voice: { wav, previewId }, signal: timeout(),
    });
    if (receipt?.ok === true) return receipt;
  } catch (e) {
    if (e instanceof ApiError && e.status < 500) throw e;
  }
  // 只查询这一份预览的回执。即使网络中断，也不重复发送录音或重新授权。
  try {
    const receipt = await apiRequest<Receipt>(base + "/receipt", {
      method: "POST", body: { previewId }, signal: timeout(),
    });
    if (receipt?.ok === true && receipt.version && receipt.releaseId) return receipt;
  } catch { /* 旧服务端可能没有查询入口。 */ }
  throw new Error("暂未核实发布结果，请勿重复提交。");
}

export function VoiceAdmin() {
  const [short, setShort] = useState(false);
  const [local, setLocal] = useState(false);
  const [open, setOpen] = useState(false);
  const [state, setState] = useState<State | null>(null);
  const [edit, setEdit] = useState<Edit | null>(null);
  const [scope, setScope] = useState<Scope | null>(null);
  const [targets, setTargets] = useState<string[]>([]);
  const [renew, setRenew] = useState<string[]>([]);
  const [ready, setReady] = useState<Blob | null>(null);
  const [pending, setPending] = useState<{ id: string; action: Change } | null>(null);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");
  const [unknown, setUnknown] = useState(false);
  const lock = useRef(false);

  function begin(next: Edit | null) {
    setReady(null);
    setPending(null);
    setScope(next?.release?.scope ?? null);
    setTargets(next?.release?.status === "active" ? next.release.targets : []);
    setRenew([]);
    setEdit(next);
    setError("");
    setNotice("");
  }

  async function run(write?: () => Promise<Result>) {
    if (lock.current) return;
    lock.current = true;
    setBusy(true);
    setError("");
    setNotice("");
    let result: Result | undefined;
    try {
      if (write) {
        result = await write();
        begin(null);
      }
      const fresh = await apiRequest<State>(base, { signal: timeout() });
      setState(fresh);
      setUnknown(false);
      if (result) {
        if (result.matches(fresh)) setNotice(result.message);
        else setError("当前讲解与本次操作不一致，请核对下方的稿本、音色和使用范围，勿重复提交。");
      }
    } catch (e) {
      if (result || !write) {
        setUnknown(true);
        setError((result ? "已收到操作回执，暂未核实当前讲解。请勿重复提交。" : "当前讲解读取失败。请重新核对。") + formatApiError(e));
      } else if (!(e instanceof ApiError) || e.status >= 500 || e.status === 409) {
        setUnknown(true);
        setError(formatApiError(e) + " 请先重新核对「当前讲解」，确认是否已生效。");
      } else setError(formatApiError(e));
    } finally {
      lock.current = false;
      setBusy(false);
    }
  }

  function refresh() {
    begin(null);
    setOpen(true);
    void run();
  }

  const options = state?.options ?? [];
  const label = (id: string) => options.find(t => t.id === id)?.label ?? "原对象已不可用";
  const missing = targets.filter(id => !options.some(t => t.id === id));
  const available = scope === "self" || (scope === "family" && targets.length > 0 && !missing.length);
  const hasRecording = edit?.mode === "scope" || !!ready;
  const authorizing = edit?.mode === "scope" ? "授权并更新范围" : "授权并发布";
  const source = edit?.release;
  const replacing = source?.status === "active" ? source : undefined;
  const reopening = source?.status === "stopped";
  const active = (range: Scope, ref?: Release) => state?.releases.find(r =>
    r.status === "active" && r.scope === range && sameSlot(r, ref));
  const family = active("family", source);
  const existing = scope && !replacing ? active(scope, source) : undefined;
  const chosen = (range: Scope, ids: string[]) => range === "self" ? "仅自己" : ids.map(label).join("、");
  const removed = replacing?.targets.filter(id => !targets.includes(id)) ?? [];

  function publish() {
    if (!edit || !scope || !state || !available || !hasRecording || unknown || existing) return;
    if (edit.mode === "recording" && script(source) !== SCRIPT) return;
    void run(async () => {
      const { previewId } = await apiRequest<{previewId: string}>(base + "/preview", {
        method: "POST", signal: timeout(),
        body: { version: state.version, scope, targets, renew, releaseId: replacing?.id, approved: true,
          // 停用记录只提供稿本和音色，旧许可留给原课。旧站点仍用原来的单稿接口。
          ...(reopening && (source.scriptId || source.timbre) ? { scriptId: script(source), timbre: timbre(source) } : {}) },
      });
      if (!previewId) throw new Error("未取得本次使用范围的确认，录音未上传。");
      const receipt = edit.mode === "scope"
        ? await apiRequest<Receipt>(base + "/scope", { method: "POST", body: { previewId }, signal: timeout() })
        : await upload(previewId, ready!);
      const summary = voice(source) + " · " + chosen(scope, targets);
      return {
        message: summary + (edit.mode === "scope"
          ? "，已更新使用范围。移出的成员将在手机收到更新或授权到期后停用。"
          : "，已发布。手机下次同步时，有匹配的培训课才会下载。无需重新发课。"),
        matches: fresh => {
          if (receipt?.ok !== true || state.version === fresh.version || (receipt.version && receipt.version !== fresh.version)) return false;
          const saved = fresh.releases.find(r => r.mine && r.scope === scope && r.status === "active" && sameSlot(r, source));
          return !!saved && (!receipt.releaseId || saved.id === receipt.releaseId)
            && (replacing ? saved.id === replacing.id : !state.releases.some(r => r.id === saved.id))
            && saved.targets.length === targets.length && targets.every(id => saved.targets.includes(id));
        },
      };
    });
  }

  function change(release: Release, action: Change) {
    if (!state || unknown) return;
    const { id } = release;
    void run(async () => {
      const receipt = await apiRequest<Receipt>(base + "/change", {
        method: "POST", signal: timeout(), body: { version: state.version, id, action },
      });
      return {
        message: voice(release) + " · " + (release.scope === "self" ? "仅自己" : "指定成员和设备") + "，"
          + (action === "revoke" ? "已撤回。断网手机在下次核对或授权到期后停用。"
            : action === "stop" ? "已停止作为默认。正在跟练的课仍按原授权处理。" : "已删除服务器上的播放副本。"),
        matches: fresh => {
          if (receipt?.ok !== true || state.version === fresh.version) return false;
          const saved = fresh.releases.find(r => r.id === id);
          if (action === "delete" || (action === "revoke" && !release.mine)) return !saved;
          return saved?.status === (action === "stop" ? "stopped" : "revoked");
        },
      };
    });
  }

  if (short) return <section class="card" aria-label="跟练声音">
    <div role="note" class="banner info">{DECLARATION_TEXT}</div>
    <VoicePackAdmin close={() => { setShort(false); refresh(); }}/>
  </section>;

  return <section class="card" aria-label="跟练声音">
    <div class="row-between">
      <div>
        <h2 class="h2">跟练声音</h2>
        <span class="muted">自录讲解与短口令分开管理。本机试听不会发布声音。</span>
      </div>
      <button type="button" class="btn" aria-expanded={open} disabled={busy}
        onClick={() => {
          setLocal(false);
          if (open || edit) setOpen(!open);
          else refresh();
        }}>
        {open ? "收起跟练声音" : "管理跟练声音"}
      </button>
    </div>
    {open && <>
      <div role="note" class="banner info">{DECLARATION_TEXT}</div>
      {!local && state?.restored && <div class="banner warn">家庭备份不含录音。恢复后，请重新选择本机文件并授权发布。</div>}
      {!local && notice && <div role="status" class="banner ok">{notice}</div>}
      {busy && <div role="status">正在核对，请稍候…</div>}
      {!local && error && <div class="banner danger" role="alert">{error}</div>}
      {unknown && !local && <div><button type="button" class="btn" disabled={busy} onClick={refresh}>重新核对当前讲解</button></div>}
      {!busy && !edit && !local && <div class="row-between card-soft">
        <div><strong>站点短口令</strong>
          <div class="muted">管理另获站点授权的口令。更新短口令不会更换动作讲解。</div>
        </div>
        <button type="button" class="btn" onClick={() => { setPending(null); setShort(true); }}>短口令</button>
      </div>}
      {!busy && !edit && (local ? <LocalVoiceReview close={() => setLocal(false)} /> : <div class="row-between card-soft">
        <div><strong>合成讲解与短口令</strong>
          <div class="muted">可在本机听样、查缺项。不会更改已发布的讲解。</div>
        </div>
        <button type="button" class="btn" onClick={() => { setPending(null); setLocal(true); }}>检查本地文件</button>
      </div>)}
      {!local && state && !unknown && !edit && <div class="stack">
        <div class="row-between">
          <h3 class="h3">当前讲解</h3>
          <div class="row">
            <button type="button" class="btn" disabled={busy} onClick={refresh}>刷新</button>
            <button type="button" class="btn primary" disabled={busy} onClick={() => begin({ mode: "recording" })}>添加跟练讲解</button>
          </div>
        </div>
        <div class="muted">首周「腿臀训练」培训课中的一级徒手深蹲可用 50 秒自录讲解。手机先选本人获准的讲解，再考虑家庭讲解。音色同名不保证同声，普通课不增加讲解。</div>
        {!state.releases.length && <span class="muted">还没有自录讲解。可在编排器「更多 → 声音与节奏 → 自己录讲解」录制并下载完整试听稿。</span>}
        {state.releases.map(r => {
          const conflict = r.status === "stopped" ? active(r.scope, r) : undefined;
          return <div class="card-soft" key={r.id} id={"voice-" + r.id} tabIndex={-1}>
          <div class="row-between">
            <strong>{voice(r)} · {r.totalSeconds ?? SECONDS} 秒 · {r.scope === "self" ? "仅自己" : "指定成员和设备"}</strong>
            <div class="row">
              {r.scope === "family" && r.status === "active" && timbre(r) === state.defaultTimbre && <span class="tag">家庭默认音色</span>}
              <span class={r.status === "active" ? "tag ok" : "tag"}>{r.status === "active" ? "已发布" : r.status === "stopped" ? "已停止默认" : "已撤回"}</span>
            </div>
          </div>
          <span class="muted">{new Date(r.updatedAt).toLocaleString("zh-CN")} · {r.mine ? "本人发布" : "其他管理员发布"}</span>
          {r.scope === "family" && <span>{r.mine
            ? (r.status === "active" ? "已选对象" : "原选择") + " · " + (chosen(r.scope, r.targets) || "原对象已不可用")
            : "仅发布者可查看接收对象"}</span>}
          {r.mine && r.status === "stopped" && (conflict ? <div class="row">
            <span class="muted">{conflict.mine ? "这个范围已有同稿同音色的讲解，请在已发布的记录中办理。" : "其他管理员已在这个范围发布同稿同音色的讲解，请先核对原授权。"}</span>
            <button type="button" class="btn" disabled={busy} onClick={() => document.getElementById("voice-" + conflict.id)?.focus()}>查看已发布的同音色</button>
          </div> : script(r) === SCRIPT
            ? <span class="muted">重新添加需再次校对录音并授权，原来的课仍按原授权处理。</span>
            : <span class="muted">网页暂不支持校对此稿，请用管理员终端重新添加。</span>)}
          <div class="row">
            {r.mine && r.status === "stopped" && !conflict && script(r) === SCRIPT &&
              <button type="button" class="btn" disabled={busy} onClick={() => begin({ mode: "recording", release: r })}>重新添加此音色</button>}
            {r.mine && r.status === "active" && <>
              {script(r) === SCRIPT && <button type="button" class="btn" disabled={busy} onClick={() => begin({ mode: "recording", release: r })}>更换录音</button>}
              <button type="button" class="btn" disabled={busy} onClick={() => begin({ mode: "scope", release: r })}>调整使用范围</button>
              <button type="button" class="btn" disabled={busy} onClick={() => setPending({ id: r.id, action: "stop" })}>停止作为默认</button>
            </>}
            {r.status !== "revoked" && <button type="button" class="btn danger" disabled={busy}
              onClick={() => setPending({ id: r.id, action: "revoke" })}>撤回授权</button>}
            {r.mine && r.status === "revoked" && <button type="button" class="btn danger" disabled={busy}
              onClick={() => setPending({ id: r.id, action: "delete" })}>删除播放副本</button>}
          </div>
          {pending?.id === r.id && <div class="banner warn">
            <strong>{voice(r)} · 确认{descriptions[pending.action][0]}？</strong>
            <span>{descriptions[pending.action][1]}</span>
            <div class="row">
              <button type="button" disabled={busy} class="btn" onClick={() => setPending(null)}>取消</button>
              <button type="button" disabled={busy} class="btn danger" onClick={() => change(r, pending.action)}>确认{descriptions[pending.action][0]}</button>
            </div>
          </div>}
        </div>;
        })}
      </div>}
      {edit && !unknown && <div class="stack">
        <div class="row-between">
          <h3 class="h3">{edit.mode === "scope" ? "调整使用范围" : reopening ? "重新添加此音色" : replacing ? "更换录音" : "添加跟练讲解"} · {voice(source)}</h3>
          <button type="button" class="btn" disabled={busy} onClick={() => begin(null)}>取消并返回</button>
        </div>
        {edit.mode === "recording" && <VoiceReview onReady={wav => {
          setReady(wav);
          if (!wav) {
            // 更换本机文件或重新校对，不沿用上一份草稿临时选中的接收人。
            setScope(source?.scope ?? null);
            setTargets(replacing?.targets ?? []);
            setRenew([]);
          }
        }} disabled={busy} />}
        {hasRecording && <div class="card-soft">
          <h3 class="h3">哪些人可以听？</h3>
          <div class="muted">{source?.scopeNote ?? (script(source) === SCRIPT ? "仅替换成人居家、纯徒手起始期培训第 1 周「腿臀训练」标准全量课里，一级徒手深蹲原有的 50 秒讲解。普通课不会增加讲解。" : "只适用于与本稿匹配的课程。")}</div>
          {reopening && <div class="muted">本次单独授权，不沿用已停用录音的许可。家庭默认音色保持不变。</div>}
          <fieldset disabled={busy} class="voice-targets">
            <legend>使用范围</legend>
            {(["self", "family"] as const).map(key => {
              const unavailable = edit.release ? edit.release.scope !== key : key === "family" && !!family && !family.mine;
              if (unavailable && edit.release) return null;
              return <label class="check" key={key}>
                <input type="radio" name="voice-scope" value={key} disabled={unavailable} checked={scope === key}
                  onChange={() => { setScope(key); setTargets([]); setRenew([]); }} />
                {key === "self" ? "仅自己" : "指定现有成员和设备"}
              </label>;
            })}
            {family && !family.mine && !source && <div class="muted">其他管理员已发布 {voice(family)} 的家庭讲解。请先在「当前讲解」核对原授权。</div>}
            {scope === "self" && <div class="muted">仅限本人登录账号下已有的本人独立档案，不含扫码设备。优先使用本人讲解。</div>}
            {scope === "family" && <>
              <div class="muted">只选你愿意分享录音的对象。同一账号的本人独立档案、代管档案和扫码设备分别授权。换绑后需重选设备。</div>
              {(["account", "managed", "device"] as const).map(kind => {
                const items = options.filter(o => o.kind === kind);
                if (!items.length) return null;
                return <div key={kind}>
                  <strong>{{account: "账号下已有的本人独立档案", managed: "代管成人的本人账号", device: "本次扫码绑定的设备"}[kind]}</strong>
                  {items.map(o => <label class="check" key={o.id}>
                    <input type="checkbox" checked={targets.includes(o.id)} onChange={() => {
                      setTargets(toggle(targets, o.id));
                      setRenew(renew.filter(id => id !== o.id));
                    }} />
                    {o.label}
                  </label>)}
                </div>;
              })}
              {missing.map(id => <button key={id} type="button" class="btn" onClick={() => setTargets(toggle(targets, id))}>移除不可用的对象</button>)}
              {!targets.length && <div class="muted">请在上方至少选择一个账号或设备。</div>}
            </>}
            {replacing && (scope === "self" ? ["self"] : targets.filter(id => replacing.targets.includes(id))).map(id =>
              <label class="check" key={id}>
                <input type="checkbox" checked={renew.includes(id)} onChange={() => setRenew(toggle(renew, id))}/>
                {id.startsWith("device:") ? "重新授权给这次绑定的设备 · " + label(id)
                  : "重新授权给" + (id === "self" ? "本人" : label(id)) + "，包括目前新增或重新关联的适用档案"}
              </label>)}
          </fieldset>
          {existing && <div class="banner warn">
            这个范围已发布 {voice(existing)}。请返回「当前讲解」选择该条的「更换录音」，避免覆盖原授权。
          </div>}
          {scope && available && <>
            <strong>本次选择 · {voice(source)} · {chosen(scope, targets)}</strong>
            {!!removed.length && <div class="banner warn">将移出 · {removed.map(label).join("、")}。手机收到更新或授权到期后停用。</div>}
            <div>这些对象以后符合条件的课也会使用。新增账号和档案不自动加入。录音会保存在获准的手机上，断网最多可用 7 天。撤回后，离线手机要等联网核对或到期才会停用，另存的文件无法收回。</div>
            {edit.mode === "recording" && <div class="muted">仅上传校对过的完整播放副本。家庭备份不包含录音和授权，请保管好原件。</div>}
            {location.protocol === "http:" && <div class="banner warn">当前使用明文连接，录音可能被网络中的人读取或篡改。请仅在可信家庭网络中使用，优先使用 HTTPS。</div>}
            <div>点击下方按钮即确认这是我本人的录音，同意在以上范围内使用。</div>
            <div class="row">
              <button type="button" class="btn primary" disabled={busy || !!existing} onClick={publish}>{authorizing}</button>
              <button type="button" class="btn" disabled={busy} onClick={() => begin(null)}>取消</button>
            </div>
          </>}
        </div>}
      </div>}
    </>}
  </section>;
}
