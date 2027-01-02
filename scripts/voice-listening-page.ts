import { createHash } from "node:crypto";

export type ListeningInput = {
  timbre: string;
  lock: string;
  units: Array<{
    id: string; group: string; label: string; text: string; keys: string[];
    hash: string; wav: string; required: boolean;
  }>;
  sources: Array<{ id: string; origin: string; role: string; anchor: string; sha256: string }>;
  warnings: string[];
  carried?: string[];
};

const digest = (value: string) => createHash("sha256").update(value).digest("base64");

// 生成独立文件。所有外部文本只经 textContent 输出，数据与播放代码同受脚本摘要约束。
export function listeningPage(input: ListeningInput): string {
  if (!input.lock || !input.units.length || new Set(input.units.map(u => u.id)).size !== input.units.length) {
    throw Error("核听清单缺少版本、条目或包含重复编号。");
  }
  const data = JSON.stringify(input).replaceAll("<", "\\u003c");
  const script = `"use strict";\nconst input = ${data};\n${controller}`;
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'sha256-${digest(script)}'; style-src 'sha256-${digest(style)}'; media-src data:; base-uri 'none'; form-action 'none'">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>本机复听 · 养夏</title>
<style>${style}</style>
</head>
<body>
<p id="fallback" role="alert">正在打开本机复听页。若长时间没有显示，请用浏览器打开完整的原文件。</p>
<main id="app" hidden>
  <header class="row">
    <div><b class="brand">养夏　/　短口令</b><h1 id="title"></h1></div>
    <button id="export" class="dark">导出核听记录</button>
  </header>
  <small>仅本机核听与归档 · 未自动识别 · 不会上传或自动合包</small>
  <p class="notice" id="carried" hidden></p>
  <p class="notice" id="storage" role="alert" hidden></p>
  <section class="progress">
    <div class="row"><b id="count"></b><button id="locate" class="link"></button></div>
    <progress id="meter" aria-label="必听进度"></progress>
    <div class="row"><span id="summary"></span><button id="flags" class="link"></button></div>
    <details id="info">
      <summary id="origin"></summary>
      <p id="version"></p>
      <ul id="warnings"></ul>
      <p>旧件当年的制作版本和选版次数不详。本页仅记录这次听辨，不代替来源确认或使用授权。</p>
      <div id="sources"></div>
    </details>
  </section>
  <nav id="groups" aria-label="核听分组"></nav>
  <section class="player">
    <div class="row"><b id="index"></b><button id="reveal" class="link"></button></div>
    <div id="answer" aria-live="polite">
      <h2 id="label"></h2><p id="text"></p><small id="source"></small>
    </div>
    <div id="time" hidden>
      <progress id="track" aria-label="本条播放进度"></progress>
      <small id="elapsed"></small>
    </div>
    <div class="actions">
      <button id="single">播放本条</button>
      <button id="play" class="primary">连听本组</button>
      <button id="compare"></button>
    </div>
    <p id="message" role="status"></p>
    <div class="actions">
      <button id="heard" class="primary">听清，下一条</button>
      <button id="later">稍后再听</button>
      <button id="redo">需要重做</button>
      <button id="splice">建议改拼读</button>
      <button id="undo">撤销标记</button>
    </div>
  </section>
  <div class="row queue-head"><b id="heading"></b><button id="batch" class="dark"></button></div>
  <p class="help">只确认自己听清且读法正确的条目。跳过、未播完、稍后再听或有疑问的条目不会一起确认。</p>
  <div id="queue" aria-label="本组条目"></div>
  <footer>
    <b>听完后，导出核听记录</b>
    <p id="result"></p>
    <p>导出文件只含当前版本、音色和已标记的条目，不含音频。请交回记录，或说明具体条目。改拼读需要另行调整并复听。</p>
    <p id="saveNote"></p>
    <small>未经专业审核，不是医学建议，不能替代医生的判断。</small>
  </footer>
</main>
<script>${script}</script>
</body>
</html>`;
}

const style = `
*{box-sizing:border-box}
:root{color-scheme:light;--ink:#123c37;--dim:#516963;--green:#07654e;--line:#d5e2dc;--wash:#e8f4ed;--warn:#893800}
body{background:#f4f7f3;color:var(--ink);font:16px/1.5 system-ui,"PingFang SC",sans-serif;margin:0}
main,#fallback{max-width:820px;margin:0 auto;padding:26px 22px 40px;overflow-wrap:anywhere}
h1,h2,p{margin:0}
h1{font-size:clamp(24px,4vw,32px);font-weight:720;letter-spacing:-.04em}
h2{font-size:clamp(24px,4.2vw,36px);line-height:1.3}
small,.help,footer,details,#text,#summary{color:var(--dim);font-size:14px}
.brand{color:var(--green);font-size:13px;letter-spacing:1.5px}
.row,.actions,nav{display:flex;gap:8px;align-items:center;flex-wrap:wrap}
.row{justify-content:space-between}
button{background:white;border:1px solid #b8cdc3;border-radius:11px;color:var(--ink);cursor:pointer;font:inherit;font-size:15px;font-weight:600;padding:9px 14px;min-height:44px}
button:not(:disabled):hover{filter:brightness(.95)}
button:focus-visible,summary:focus-visible{outline:3px solid #bb7426;outline-offset:2px}
button:disabled{color:#677d76;background:#edf2ef;border-color:var(--line);cursor:default}
.link{background:none;border:none;color:var(--green);padding:0;font-size:14px;min-height:36px}
.primary,nav [aria-pressed=true]{background:var(--green);color:white;border-color:var(--green)}
.dark{background:var(--ink);border-color:var(--ink);color:white}
.progress,.player{background:white;border:1px solid var(--line);border-radius:20px;padding:14px 22px;margin-top:16px}
progress{display:block;width:100%;height:7px;accent-color:var(--green);margin:5px 0;border:none;background:var(--wash);border-radius:8px;overflow:hidden;appearance:none}
progress::-webkit-progress-bar{background:var(--wash)}
progress::-webkit-progress-value{background:var(--green)}
#time{text-align:right;margin-bottom:10px}
summary{cursor:pointer;padding:8px 0 0;font-weight:600}
details p,footer p{margin:8px 0}
#sources,#queue{max-height:320px;overflow:auto;overscroll-behavior:contain}
#sources p{border-top:1px solid var(--line);padding:6px 0}
#flags,.flag,.notice,#warnings{color:var(--warn)}
.notice{background:#ffead5;border-radius:12px;padding:12px}
nav{margin-top:18px}
nav button{flex:1;padding:7px;min-width:94px}
nav span{display:block;font-size:13px;font-variant-numeric:tabular-nums;font-weight:500}
.player{padding-bottom:22px}
#answer{margin:14px 0 22px;text-align:center;display:grid;align-content:center;min-height:80px}
#text{margin-top:6px;max-height:80px;overflow:auto}
.actions button{flex:auto}
#message{font-size:14px;margin:14px 0;padding:10px 12px;border-radius:9px;background:var(--wash)}
.queue-head{margin-top:20px}
.help{margin:8px 0 12px}
#queue{background:white;border:1px solid var(--line);border-radius:16px}
#queue button{border:0;border-radius:0;width:100%;display:grid;grid-template-columns:30px 1fr minmax(60px,auto);text-align:left;align-items:center;gap:6px;padding:12px;font-weight:500}
#queue button+button{border-top:1px solid var(--line)}
#queue [aria-current=true]{background:var(--wash);box-shadow:inset 4px 0 var(--green);font-weight:700}
#queue button:focus-visible{outline-offset:-3px}
#queue span:last-child{text-align:right;font-size:14px}
.good{color:var(--green)}
footer{margin:24px 0}
@media(max-width:560px){
  main{padding:15px 12px}
  button{font-size:14px;padding:9px 10px}
  .row,.actions,nav{gap:5px}
  .progress,.player{padding:9px 12px 14px;margin-top:12px}
  nav{margin-top:10px}
  nav button{min-width:45px;padding:6px 2px}
  nav span{font-size:12px}
  #answer{margin:8px 0 12px;min-height:64px}
  #message{margin:9px 0}
  .queue-head{margin-top:12px}
  #queue button{grid-template-columns:22px 1fr minmax(50px,auto)}
}
`;

// 只保存核听事实。用音色、选择清单和逐条摘要隔离进度。核定与授权在另外的入口办理。
const controller = String.raw`
const $ = id => document.getElementById(id);
const { lock, timbre } = input;
// 先分辨方向和容易混淆的短词。保留清单的编号与整组连听的原顺序。
const focusKeys = new Set(['tok:吸','tok:呼','tok:10','tok:10_short','tok:深吸气','tok:慢呼气']);
const rank = u => u.group === '词元' && focusKeys.has(u.keys[0]) ? 0 :
  1 + ['词元', '整句', '拼读', '原拍', '连听'].indexOf(u.group);
const units = input.units.slice().sort((a,b) => rank(a) - rank(b));
const required = units.filter(u => u.required);
const byId = new Map(units.map(u => [u.id, u]));
const origins = new Map(input.sources.map(s => [s.id, s]));
const groups = new Map();
for (const u of units) {
  if (!groups.has(u.group)) groups.set(u.group, []);
  groups.get(u.group).push(u);
}
const storageKey = 'yangxia.listen.1/' + timbre + '/' + lock;
const played = new Set();
const decisions = new Map();
const issue = u => ['splice', 'redo'].includes(decisions.get(u.id));
const confirmed = u => decisions.get(u.id) === 'heard';
const eligible = u => played.has(u.id) && !decisions.has(u.id);
const canSplice = u => /^item-\d+$/.test(u.id) && u.keys.length === 1 && u.keys[0].startsWith('phrase:');
const counterpart = u => canSplice(u) ? byId.get(u.id.replace('item-', 'splice-')) :
  /^splice-\d+$/.test(u.id) ? byId.get(u.id.replace('splice-', 'item-')) : undefined;
const list = (parent, value, tag = 'p') => {
  const el = document.createElement(tag);
  el.textContent = value;
  parent.append(el);
  return el;
};

let current = required[0] || units[0], reveal = false, saved = null, conflict = false;
function storageNotice(message) {
  $('storage').hidden = false;
  $('storage').textContent = message;
}
function unavailable() {
  $('saveNote').textContent = '浏览器无法保存进度，关闭前请导出记录。';
  storageNotice($('saveNote').textContent);
}
function stale() {
  conflict = true;
  $('export').disabled = true;
  storageNotice('另一页修改了同一份核听记录。请刷新此页再继续，本页已暂停保存和导出。');
}
function restore() {
  try {
    saved = localStorage.getItem(storageKey);
    if (saved === null) {
      for (const id of input.carried || []) {
        if (!byId.has(id) || !/^(item|splice)-[0-9]+$/.test(id)) continue;
        played.add(id);
        decisions.set(id, 'heard');
      }
      if (decisions.size) {
        $('carried').hidden = false;
        $('carried').textContent = '沿用上一版已核对的相同内容 ' + decisions.size + ' 项，变更处请重新听。';
        current = required.find(u => !confirmed(u)) || current;
        save();
      }
      return;
    }
    const record = JSON.parse(saved);
    if (record.lock !== lock || record.timbre !== timbre || !Array.isArray(record.rows)) return;
    for (const row of record.rows) {
      const u = byId.get(row?.id);
      if (!u || row.hash !== u.hash || row.played !== true) continue;
      played.add(row.id);
      if (['heard', 'redo', 'later'].includes(row.decision) || row.decision === 'splice' && canSplice(u)) {
        decisions.set(u.id, row.decision);
      }
    }
    current = byId.get(record.current) || current;
  } catch {
    unavailable();
  }
}
function save() {
  if (conflict) return;
  try {
    if (saved !== localStorage.getItem(storageKey)) return stale();
    const rows = input.units.filter(u => played.has(u.id)).map(({id, hash}) =>
      ({id, hash, played: true, decision: decisions.get(id)}));
    const value = JSON.stringify({lock, timbre, current: current.id, rows});
    localStorage.setItem(storageKey, value);
    saved = value;
  } catch {
    unavailable();
  }
}
addEventListener('storage', e => { if (e.key === null || (e.key === storageKey && e.newValue !== saved)) stale(); });

const badges = { heard: '已听清', later: '稍后听', redo: '需重做', splice: '建议拼读' };
const status = u => badges[decisions.get(u.id)] || (played.has(u.id) ? '待确认' : '待听');
const visible = u => reveal || played.has(u.id);
function describeSource(u) {
  if (u.id.startsWith('splice-')) return u.id + ' · ' + u.keys.map(k => k.replace('tok:', '')).join(' ＋ ');
  const s = u.id.startsWith('item-') && origins.get(u.keys[0]);
  return s ? u.id + ' · ' + s.origin + ' · ' + s.role + (s.role !== s.anchor ? ' · 任务基准 ' + s.anchor : '') : u.id;
}
const marked = () => units.filter(u => issue(u) || decisions.get(u.id) === 'later');
const next = (rows, u) => {
  const pivot = units.indexOf(u);
  return rows.find(v => units.indexOf(v) > pivot) || rows[0];
};
const batchable = () => groups.get(current.group).filter(eligible);
let audio, timer, queue;
function paint(note = '') {
  const group = groups.get(current.group);
  const done = required.filter(confirmed).length;
  const open = required.length - done;
  const flags = marked();
  const count = batchable().length;
  const linked = counterpart(current);
  const active = !!audio || !!timer;
  $('meter').max = required.length || 1;
  $('meter').value = done;
  $('count').textContent = '必听已确认 ' + done + ' / ' + required.length;
  $('locate').textContent = open ? '下一条待办 →' : '查看导出说明';
  $('flags').hidden = !flags.length;
  $('flags').textContent = '查看标记 ' + flags.length + ' →';
  $('summary').textContent = '待听 ' + required.filter(u => !played.has(u.id)).length +
    '　待确认 ' + required.filter(eligible).length + '　稍后或存疑 ' + flags.length;
  $('result').textContent = open ? '还有 ' + open + ' 条必听未确认，可先导出需要调整的条目。' :
    units.some(issue) ? '必听已核听，仍有反馈待处理。' : '本版必听已核听。导出后请交回记录，等待单独核定。';

  for (const button of $('groups').children) {
    const set = groups.get(button.dataset.group);
    button.setAttribute('aria-pressed', String(set === group));
    button.lastChild.textContent = set.filter(confirmed).length + '/' + set.length;
  }
  $('index').textContent = current.group + '　' + (group.indexOf(current) + 1) + '/' + group.length +
    '　' + status(current) + (current.required ? '' : ' · 选听');
  $('label').textContent = visible(current) ? current.label : '先听，再看原文';
  $('text').textContent = visible(current) ? (current.label.endsWith(current.text) ? '' : current.text) :
    '完整播完后显示这一条的文字';
  $('source').textContent = visible(current) ? describeSource(current) : '';
  $('reveal').textContent = reveal ? '隐藏未听原文' : '显示全部原文';
  if (!audio) $('time').hidden = true;
  $('message').textContent = note || (active ? '正在播放，请听完再判断。' :
    !played.has(current.id) ? '点「播放本条」或连续听本组未播完的条目。' :
    confirmed(current) ? '这条已确认听清。点「撤销标记」后可重新判断。' :
    decisions.get(current.id) === 'later' ? '已留待复听。点「撤销标记」可重听并重新确认。' :
    issue(current) ? '已标记，导出后可交回反馈。要改判断，请先撤销。' :
    '请核对读法、音色和节奏。可听完整组后再一起确认。');
  $('compare').hidden = !linked;
  $('compare').textContent = canSplice(current) ? '对比拼读' : '对比整句';
  $('single').textContent = active ? '停止播放' : played.has(current.id) ? '再听本条' : '播放本条';
  $('play').disabled = active;
  $('play').textContent = group.some(u => !played.has(u.id)) ? '连听本组' : '重听本组';
  $('heard').disabled = !eligible(current);
  $('later').hidden = $('redo').hidden = decisions.has(current.id);
  $('splice').hidden = !canSplice(current) || decisions.has(current.id);
  $('later').disabled = $('redo').disabled = $('splice').disabled = !played.has(current.id);
  $('undo').hidden = !decisions.has(current.id);
  $('heading').textContent = '本组 · ' + current.group;
  $('batch').textContent = '确认听清本组 ' + count + ' 条';
  $('batch').disabled = !count || active;

  const box = $('queue');
  if (box.dataset.group !== current.group) {
    box.replaceChildren();
    box.dataset.group = current.group;
    group.forEach((u, i) => {
      const b = list(box, '', 'button');
      list(b, String(i + 1).padStart(2, '0'), 'span');
      list(b, '', 'span');
      list(b, '', 'span');
      b.onclick = () => {
        select(u);
        $('index').scrollIntoView({block:'nearest'});
      };
    });
  }
  group.forEach((u, i) => {
    const b = box.children[i];
    b.setAttribute('aria-current', String(u === current));
    b.children[1].textContent = visible(u) ? u.label : '原文已隐藏';
    b.children[2].textContent = status(u);
    b.children[2].className = confirmed(u) ? 'good' : issue(u) ? 'flag' : '';
    if (u === current) {
      const top = b.getBoundingClientRect().top - box.getBoundingClientRect().top;
      if (top < 0 || top + b.offsetHeight > box.clientHeight) box.scrollTop += top;
    }
  });
}

// 每次播放都单独绑定对象。切换、跳转、隐藏页面或播放出错不增加完整播放计数。
function stop() {
  clearTimeout(timer);
  timer = undefined;
  queue = undefined;
  const old = audio;
  audio = undefined;
  if (old) old.pause();
}
function select(u, note) {
  stop();
  current = u;
  save();
  paint(note);
}
function play(u) {
  current = u;
  save();
  timer = undefined;
  const clip = audio = new Audio('data:audio/wav;base64,' + u.wav);
  const failed = () => {
    if (audio === clip) select(u, '未能完整播放，请重新播放本条。');
  };
  clip.ontimeupdate = clip.onloadedmetadata = () => {
    if (audio !== clip || !Number.isFinite(clip.duration) || clip.duration < 3) return;
    $('time').hidden = false;
    $('track').max = clip.duration;
    $('track').value = clip.currentTime;
    $('elapsed').textContent = Math.floor(clip.currentTime) + ' / ' + Math.ceil(clip.duration) + ' 秒';
  };
  clip.onseeking = clip.onerror = clip.onratechange = failed;
  clip.onpause = () => { if (!clip.ended) failed(); };
  clip.onended = () => {
    if (audio !== clip) return;
    if (!clip.ended || clip.seeking || document.hidden) return failed();
    audio = undefined;
    played.add(u.id);
    save();
    if (queue?.length) {
      timer = setTimeout(() => play(queue.shift()), 500);
      paint('已播完本条。点「停止播放」可停下标记。');
    } else {
      const end = queue ? '本组连听结束。请看下方列表，标出疑问后再确认。' : '';
      queue = undefined;
      paint(end);
    }
  };
  paint();
  clip.play().catch(failed);
}
function suspend() {
  if (audio || timer) select(current, '播放已中断。未播完的条目请从头再听。');
}
document.addEventListener('visibilitychange', () => { if (document.hidden) suspend(); });
addEventListener('pagehide', suspend);
$('single').onclick = () => audio || timer ? suspend() : play(current);
$('play').onclick = () => {
  const group = groups.get(current.group);
  queue = group.filter(u => !played.has(u.id));
  if (!queue.length) queue = group.slice();
  play(queue.shift());
};
$('compare').onclick = () => {
  const other = counterpart(current);
  stop();
  play(other);
};
$('reveal').onclick = () => { reveal = !reveal; paint(); };
$('flags').onclick = () => select(next(marked(), current));
$('locate').onclick = () => {
  const pending = required.filter(u => !confirmed(u));
  if (pending.length) select(next(pending, current));
  else $('result').scrollIntoView();
};
function advance() {
  const pending = required.filter(u => !decisions.has(u.id));
  select(next(pending, current) || next(marked(), current) || current,
    pending.length ? '' : marked().length ? '还有标记待处理，请复听或导出反馈。' : '必听已确认，可以导出核听记录。');
}
for (const action of Object.keys(badges)) {
  $(action).onclick = () => {
    if (!played.has(current.id) || decisions.has(current.id)) return;
    decisions.set(current.id, action);
    if (action === 'heard') advance();
    else select(current);
  };
}
$('undo').onclick = () => {
  decisions.delete(current.id);
  played.delete(current.id);
  select(current, '已撤销。请重新听完这一条，再做判断。');
};
$('batch').onclick = () => {
  const group = batchable();
  if (group.length && confirm('我已完整听清本组下列 ' + group.length + ' 条，读法和节奏都合适。确认记录？\n\n' +
    group.map(u => u.label).join('、'))) {
    for (const u of group) decisions.set(u.id, 'heard');
    advance();
  }
};
$('export').onclick = () => {
  stop();
  save();
  if (conflict) return;
  const rows = input.units.filter(u => played.has(u.id) && ['heard','redo','splice'].includes(decisions.get(u.id)));
  const report = {schema:'yangxia.listening/1', lock, timbre,
    decisions: rows.map(({id, hash}) => ({id, hash, decision:decisions.get(id)}))};
  const file = new Blob([JSON.stringify(report, null, 2)], {type:'application/json'});
  const link = document.createElement('a');
  link.download = (timbre === 'male' ? 'male' : 'female') + '-listening.json';
  link.href = URL.createObjectURL(file);
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 30000);
  paint('已请求下载核听记录。请交回 JSON 文件。未确认或稍后再听的条目不会列入。');
};

$('saveNote').textContent = '进度保存在本浏览器。下次用同一浏览器打开原文件即可继续。';
restore();
for (const [group, items] of groups) {
  const button = list($('groups'), group, 'button');
  button.dataset.group = group;
  list(button, '', 'span');
  button.onclick = () => select(items.find(u => !decisions.has(u.id)) || items[0]);
}
const voice = timbre === 'male' ? '男声' : '女声';
$('title').textContent = voice + '复听';
document.title = voice + '复听 · 养夏';
$('version').textContent = '当前版本　' + lock;
const old = input.sources.filter(s => s.origin === '沿用旧件').length;
$('origin').textContent = '查看来源 · 新交 ' + (input.sources.length - old) + ' 条，旧件 ' + old + ' 条' +
  (input.warnings.length ? ' · ' + input.warnings.length + ' 项提示' : '');
for (const warning of input.warnings) list($('warnings'), warning, 'li');
for (const s of input.sources) {
  list($('sources'), s.id + ' · ' + s.origin + ' · 原角色 ' + s.role + ' · 任务要求 ' + s.anchor + ' · ' + s.sha256);
}
$('fallback').hidden = true;
$('app').hidden = false;
paint();
`;
