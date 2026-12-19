// Android 仅打开固定网页入口。浏览器身份要单独确认，选档之前不使用默认档案。
import { relationship } from "../lib/identity.ts";
import type { AuthMe, ProfileSummary } from "../types.ts";
import { DECLARATION_TEXT } from "../types.ts";

export function OpenOriginal({
  me,
  rescheduling = false,
  profiles,
  opening,
  onConfirm,
  onSwitch,
  onPending,
  onSelect,
}: {
  me: AuthMe;
  rescheduling?: boolean;
  profiles: ProfileSummary[];
  opening: "account" | "loading" | "choose";
  onConfirm: () => void;
  onSwitch: () => void;
  onPending: () => void;
  onSelect: (p: ProfileSummary) => void;
}) {
  const choosing = opening === "choose";
  return (
    <main class="card auth-card open-original">
      <span class="eyebrow">养夏 · {rescheduling ? "核对改课日期" : "原档办理"}</span>
      <h1 class="h1">{choosing ? "选择要核对的原档案" : "先核对网页账号"}</h1>
      <p>
        网页当前登录的是 <strong>{me.user.username}</strong>
      </p>
      {choosing ? (
        <>
          {rescheduling && <p>核对手机上显示的档案代号。进入“排课中心”后选择原日期查看可改日期，发布后回手机“今天”刷新。</p>}
          <div class="stack" role="group" aria-label="选择原档案">
            {profiles.map((p) => (
              <button type="button" class="btn original-option" key={p.id} disabled={rescheduling && (!p.canManage || p.identityState !== "active")} onClick={() => onSelect(p)}>
                <strong>{p.code}</strong>
                <span>
                  {relationship(p, me.user.id)}
                  {!p.canManage ? " · 仅可查看" : ""}
                </span>
              </button>
            ))}
          </div>
          {!me.isTeen && !rescheduling && (
            <div class="notice plain stack">
              <span>{!profiles.length && "还没有正式档案。"}若上次只保存了准备资料，请到“家庭与档案 → 待开始 → 继续准备”。</span>
              <button class="btn primary" type="button" onClick={onPending}>
                查看待开始记录
              </button>
            </div>
          )}
          <p class="muted">
            {!profiles.length && me.isTeen && "这个账号没有可查看的档案。"}
            找不到原档？请先核对站点和账号，不必重新建档。代管档案请有管理权限的家人打开，与你当面办理。
          </p>
        </>
      ) : (
        <>
          <p class="muted">浏览器和手机 App 可能登录了不同账号。请用原账号继续。{rescheduling ? "代管档案请由有排课权限的家人办理。" : "补办前请先不要登录 App 或扫码绑定。"}</p>
          <button type="button" class="btn primary" disabled={opening === "loading"} onClick={onConfirm}>
            {opening === "loading" ? "正在读取可选档案…" : "用此账号继续"}
          </button>
        </>
      )}
      <button type="button" class="btn" onClick={onSwitch}>
        切换账号
      </button>
      <small class="muted">切换会退出当前网页账号。</small>
      <div class="banner info">{DECLARATION_TEXT}</div>
    </main>
  );
}
