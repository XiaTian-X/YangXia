import { useEffect, useRef, useState } from "preact/hooks";
import { ApiError, formatApiError } from "../../lib/api.ts";
import { PackEditor, source, term } from "./PackEditor.tsx";
import { BlockContent } from "./BlockContent.tsx";
import { Pairing } from "./Pairing.tsx";
import { readSiteFolder } from "./site-pack.ts";
import { active, audience, canBlock, catalog, changed, changePack, commit, compare, findReceipt, matches, previewPack,
  seriesLabel, title, type Catalog, type Change, type Choice, type Draft, type Expectation, type Receipt, type Release } from "./registry.ts";

const changeText = {
  default: ["设为家庭默认", "获准的手机可在短口令设置中按系列编号核对家庭推荐。不会自动下载或替换已选声音，不影响已开始的课。", "已设为家庭默认。"],
  stop: ["停止新用", "新开练不再用这版，已开始的课可在原授权期限内播完。不会自动改用新版。", "已停止新用。"],
  revoke: ["撤回短口令", "仅撤回这一版。手机收到后立即停用这版并清理对应授权，断网最长 7 天仍可能在原授权内使用。其他版本、独立获准的内置声音和练习记录保留。", "已撤回，断网手机等收到更新或授权到期后停用。"],
  delete: ["删除短口令版本", "删除这条记录，若没有其他版本引用，也会删除服务器上的播放副本。无法恢复，请先核对本机原件。", "已删除此版本，仍在共用的播放副本会保留。"],
};
type Pending = { item: Release; action: Change };
type Waiting = { expected: Expectation; receipt?: Receipt };
const status = (r: Release) => r.blocked ? "内容已停用" : r.status === "revoked" ? "已撤回" : r.expired ? "依据已到期" :
  r.status === "stopped" ? "已停止新用" : "已发布";

export function VoicePackAdmin({ close }: { close: () => void }) {
  const [state, setState] = useState<Catalog>();
  const [draft, setDraft] = useState<Draft>();
  const [block, setBlock] = useState<Release>();
  const [pair, setPair] = useState<Release>();
  const [pending, setPending] = useState<Pending>();
  const [expected, setExpected] = useState<Expectation>();
  const [waiting, setWaiting] = useState<Waiting>();
  const [busy, setBusy] = useState(false);
  const [stale, setStale] = useState(false);
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");
  const [generation, reset] = useState(0);
  const lock = useRef(false);
  const input = useRef<HTMLInputElement>(null);
  const top = useRef<HTMLHeadingElement>(null);

  function edit(next?: Draft, focusId?: string) {
    setPending(undefined);
    setExpected(undefined);
    setDraft(next);
    setError("");
    setNotice("");
    setStale(false);
    reset(i => i + 1);
    requestAnimationFrame(() => (focusId ? document.getElementById("pack-" + focusId) : top.current)?.focus());
  }

  async function run(task: () => Promise<void>, mutating = false) {
    if (lock.current) return;
    lock.current = true;
    setBusy(true);
    setNotice("");
    setError("");
    try { await task(); }
    catch (e) {
      const conflict = e instanceof ApiError && e.status === 409;
      if (conflict || mutating) {
        setStale(true);
        setExpected(undefined);
        setPending(undefined);
      }
      const reason = e instanceof ApiError && e.status === 404 && !state
        ? "本站尚不支持短口令管理。可返回当前讲解，继续使用原有录音。" : formatApiError(e);
      setError((conflict ? "这次修改没有生效。" : "") + reason +
        (conflict ? " 请重读目录，核对最新版本和对象。" : mutating ? " 请先核对最新状态，不要重复提交。" : ""));
      top.current?.focus();
    } finally {
      setBusy(false);
      lock.current = false;
    }
  }

  function refresh(preserve = false) {
    void run(async () => {
      setStale(true);
      const fresh = await catalog();
      setState(fresh);
      const pack = preserve && draft?.pack;
      edit(pack ? { pack } : undefined);
      if (pack && state) {
        const before = compare(state, pack.sheet).previous;
        const after = compare(fresh, pack.sheet).previous;
        setNotice("已保留本机文件，重新核对后才能提交。原在用版本 · " + (before ? title(before) : "无") +
          "，当前在用版本 · " + (after ? title(after) : "无") + "。");
      }
    });
  }
  useEffect(() => { refresh(); }, []);

  function inspect(files: File[]) {
    if (lock.current || !files.length) return;
    edit();
    void run(async () => {
      const pack = await readSiteFolder(files);
      edit({ pack });
    });
  }

  async function verify(transaction: Waiting) {
    const { expected, receipt } = transaction;
    setWaiting(transaction);
    const fresh = await catalog();
    setState(fresh);
    if (!receipt) throw Error("结果待核对。已重读目录，尚未查到这一次的回执。");
    setWaiting(undefined);
    edit();
    if (!matches(fresh, expected, receipt)) {
      setError("操作回执与当前版本或对象不一致。请先核对最新目录，勿重复提交。");
      return;
    }
    const saved = fresh.releases.find(r => r.id === receipt.releaseId)!;
    const result = expected.preview.action === "unchanged" ? "这套声音已经存在，上传量 0 B，未新增版本或授权。" :
      expected.preview.action === "scope" ? "已更新使用范围，音频上传量 0 B。移出的对象联网核对或到期后停用。" :
        "短口令已发布，讲解未更改。手机刷新后可自行选择，无需重新发课。";
    setNotice(title(saved) + " · " + seriesLabel(fresh, saved) + " · " + audience(fresh, saved.scope, saved.targets) + "。" + result);
  }

  function preview(choice: Choice) {
    if (!state || !draft || stale || waiting) return;
    void run(async () => {
      const result = await previewPack(state.version, draft, choice);
      const next = { draft, choice, preview: result, version: state.version };
      if (result.action === "unchanged") await verify({ expected: next, receipt: await commit(next) });
      else setExpected(next);
    });
  }

  function confirm() {
    if (!expected || stale || waiting) return;
    void run(async () => {
      let receipt: Receipt;
      try { receipt = await commit(expected); }
      catch (e) {
        if (e instanceof ApiError && e.status < 500) throw e;
        return verify({ expected });
      }
      await verify({ expected, receipt });
    }, true);
  }

  function recheck() {
    if (!waiting) return;
    void run(async () => {
      const { expected, receipt } = waiting;
      if (receipt || expected.preview.action === "unchanged") return verify(waiting);
      const saved = await findReceipt(expected.preview.previewId).catch(() => undefined);
      return verify({ expected, receipt: saved });
    });
  }

  function endQuery() {
    if (!waiting) return;
    const { draft, choice } = waiting.expected;
    void run(async () => {
      // 先重读再退出。目录只能说明当前状态，不能证明原请求成功，尤其是原对象续权。
      const fresh = await catalog();
      const current = draft.pack ? compare(fresh, draft.pack.sheet).existing :
        fresh.releases.find(r => r.id === draft.release.id && r.mine && active(r));
      const sameTargets = current && current.scope === choice.scope && current.targets.length === choice.targets.length &&
        choice.targets.every(id => current.targets.includes(id));
      const match = !current ? "当前目录中没有找到对应的在用版本。" :
        (sameTargets ? "当前目录中有相同内容和对象。" : "当前目录中的使用对象与原选择不同。") +
        title(current) + " · " + seriesLabel(fresh, current) + " · " + audience(fresh, current.scope, current.targets) + "。";
      setState(fresh);
      setWaiting(undefined);
      edit();
      setError("已结束查询，本次提交仍未核实。" + match + "请按下方最新目录核对版本和使用范围，勿重复提交。");
    });
  }

  function change({ item, action }: Pending) {
    if (!state || stale || waiting) return;
    void run(async () => {
      await changePack(state.version, item.id, action);
      const fresh = await catalog();
      setState(fresh);
      edit();
      if (changed(fresh, state.version, item, action)) setNotice(title(item) + " · " + seriesLabel(state, item) + " · " + changeText[action][2]);
      else setError("当前短口令状态与操作不一致，请先核对列表，不要重复提交。");
    }, true);
  }

  if (block && state) return <BlockContent state={state} item={block}
    close={reload => {
      setBlock(undefined);
      if (reload) refresh();
      else edit(undefined, block.id);
    }}
    done={fresh => {
      setBlock(undefined);
      setState(fresh);
      edit();
      setNotice(title(block) + " · " + seriesLabel(state, block) + " · 已核实相同内容已停用。请让相关手机联网刷新，离线或旧版手机可能仍能播放。");
    }}/>;
  if (pair) return <Pairing short={pair} close={() => { setPair(undefined); refresh(); }}/>;
  const baseline = state?.releases.find(r => r.default);
  const editable = state && !stale && !waiting;
  return <section class="stack" aria-label="短口令" style={{ overflowWrap: "anywhere" }}>
    <div class="row-between">
      <h3 class="h2" tabIndex={-1} ref={top}>短口令</h3>
      <button class="btn" type="button" disabled={busy} onClick={close}>返回当前讲解</button>
    </div>
    {busy && <div role="status">正在核对，请稍候…</div>}
    {notice && <div class="banner ok" role="status">{notice}</div>}
    {error && <div class="banner warn" role="alert">{error}</div>}
    {waiting ? <div class="banner warn">
      <strong>结果待核对</strong>
      <span>回执在提交成功后 10 分钟内可查。查不到时可结束查询并重新读取目录。离开本页也会结束查询，已发出的操作不会撤销或重发。</span>
      <div class="row">
        <button type="button" class="btn" disabled={busy} onClick={recheck}>查询原回执</button>
        <button type="button" class="btn" disabled={busy} onClick={endQuery}>结束查询并核对目录</button>
      </div>
    </div> : stale ? <div class="row">
      <button type="button" class="btn" disabled={busy} onClick={() => refresh(true)}>重新读取并比较</button>
      {draft?.pack && <button type="button" class="btn" disabled={busy} onClick={() => refresh()}>暂不修改</button>}
    </div> : null}
    {editable && draft && <PackEditor key={generation} state={state!} draft={draft} busy={busy} expected={expected}
      cancel={id => edit(undefined, id)} revise={() => setExpected(undefined)} preview={preview} confirm={confirm}
      startScope={id => edit({ release: state!.releases.find(r => r.id === id)! })}/>}
    {editable && !draft && <div class="card-soft">
      <strong>检查独立的站点短口令包</strong>
      <span>选择 voice:packs prepare 生成的目录。先在本机核对，确认对象后再比对站点，不会自动发布。</span>
      <span>仅用于 18–64 岁居家、纯徒手起始期的适用标准主课。拆分课、半量课和独立活动仍按原设置。</span>
      <span class="muted">只限本站另获授权的声音。个人采用包、核听件和讲解均不能导入。家庭备份不含声音和授权，恢复后需重新发布。</span>
      <input hidden multiple type="file" aria-label="选择站点短口令文件夹" ref={el => {
        input.current = el; el?.setAttribute("webkitdirectory", "");
      }} onChange={e => {
        const files = Array.from(e.currentTarget.files ?? []);
        e.currentTarget.value = "";
        inspect(files);
      }}/>
      <div class="row">
        <button class="btn primary" type="button" disabled={busy} onClick={() => {
          if (input.current && "webkitdirectory" in input.current) input.current.click();
          else setError("此浏览器不能选择文件夹。请改用支持文件夹选择的桌面浏览器。");
        }}>检查文件</button>
        <button type="button" class="btn" disabled={busy} onClick={() => refresh()}>刷新短口令</button>
      </div>
    </div>}
    {state && (!draft || waiting) && <>
      <h4 class="h3">{waiting || stale ? "上次读取的目录" : "站点短口令版本"}</h4>
      {!state.releases.length && <span class="muted">还没有短口令。手机仍可按原设置跟练。</span>}
      {state.releases.map(r => {
        const canChange = editable && !busy;
        const button = (action: Change) => <button type="button" class={"btn" +
          (action === "delete" || action === "revoke" ? " danger" : "")} disabled={!canChange}
          onClick={() => { setPending({ item: r, action }); setNotice(""); setError(""); }}>{changeText[action][0]}</button>;
        return <div class="card-soft" key={r.id} id={"pack-" + r.id} tabIndex={-1}>
          <div class="row-between">
            <strong>{title(r)} · {source(r.sourceKind)} · {r.scope === "self" ? "仅本人" : "家庭范围"}</strong>
            <span class={active(r) ? "tag ok" : "tag"}>{status(r)}{r.default && " · 家庭默认"}</span>
          </div>
          <span>{r.mine ? "本人发布 · " + audience(state, r.scope, r.targets) : "其他管理员发布 · 仅发布者可见接收对象"}</span>
          <span class="muted">{new Date(r.updatedAt).toLocaleString("zh-CN")} · {seriesLabel(state, r)} · 修订 {r.revision.slice(0, 10)}
            {r.mine && " · 站点依据 " + r.sourceRef + " · " + term(r.validUntil!)}</span>
          {r.mine && r.supersedes && <details><summary>已核内置前代</summary><code>{r.supersedes}</code></details>}
          {r.blocked && <span>本范围的相同内容已永久停用。删除版本也不会恢复。需另制新内容，重新核实使用依据。</span>}
          {r.mine && !active(r) && !r.blocked && <span>如需再次发布，请核对新依据，从上方「检查文件」重新选人。</span>}
          {editable && <div class="row">
            {active(r) && r.mine && <>
              <button type="button" class="btn" disabled={busy} onClick={() => edit({ release: r })}>调整使用范围</button>
              {r.sourceKind === "recorded" && <button type="button" class="btn" disabled={busy}
                onClick={() => { edit(); setPair(r); }}>核对同声</button>}
            </>}
            {active(r) && !r.default && r.scope === "family" && button("default")}
            {active(r) && button("stop")}
            {!r.blocked && r.status !== "revoked" && button("revoke")}
            {r.status === "revoked" && r.mine && button("delete")}
          </div>}
          {canChange && !pending && canBlock(r) && <div class="row">
            <span class="muted">发音有误或授权失效？</span>
            <button type="button" class="btn" onClick={() => { edit(); setBlock(r); }}>核对相同内容</button>
          </div>}
          {pending?.item.id === r.id && <div class="banner warn">
            <strong>{title(r)} · {seriesLabel(state, r)} · 确认{changeText[pending.action][0]}？</strong>
            {pending.action === "default" && baseline && <span>原家庭默认 · {title(baseline)} · {seriesLabel(state, baseline)} · 修订 {baseline.revision.slice(0, 10)}</span>}
            <span>{changeText[pending.action][1]}</span>
            <div class="row">
              <button type="button" class="btn" disabled={busy} onClick={() => setPending(undefined)}>取消</button>
              <button type="button" class="btn danger" disabled={busy} onClick={() => change(pending)}>确认{changeText[pending.action][0]}</button>
            </div>
          </div>}
        </div>;
      })}
    </>}
  </section>;
}
