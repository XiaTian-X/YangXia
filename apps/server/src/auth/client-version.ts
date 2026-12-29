// 最低客户端版本（安全与适配 S1 决定 8）：旧版安卓不认识确认页、没有当天自查，收不到课，提示升级。
// 用于取课、配对、登录和当天事件。练习补传、撤回、登出不受新增取课条件影响。
import type { Context } from "hono";
import { AppError } from "../db/lock.ts";

/** 安卓的 versionCode 低于这个就收不到课。 */
export const MIN_ANDROID_VERSION_CODE = 3;
export const CLIENT_HEADER = "x-yangxia-client";

export const supportsGymSwaps = (c: Context) => c.req.header("x-yangxia-course") === "4";

// 同一课程协议的早期版本会忽略分开的口令，不能把已安装协议 4 当成支持新版播报。
export const supportsSpeech = (c: Context) => c.req.header("x-yangxia-speech") === "1";
export const speechUpgrade = "这节课使用新版报数。领呼吸时，次数只显示在屏幕上。请在原手机上更新养夏，回到「今天」刷新。不要卸载或清除数据，待传记录仍可同步。";

// 同一课程协议下的旧包不能识别青少年的新问题、减组版和离线限制。
export const supportsTeenSafety = (c: Context) =>
  c.req.header("x-yangxia-course") === "4" && c.req.header("x-yangxia-teen-safety") === "1";

export function requireTeenSafety(c: Context, age: string | null) {
  if (age === "a13" && !supportsTeenSafety(c))
    throw new AppError(426, "UPGRADE_REQUIRED", "请升级到支持青少年撞头和天热核对的养夏，再联网取课。待传记录仍可同步。");
}

export function requireClientVersion(c: Context, offlineUpload = false): void {
  const m = /^android\/(\d{1,9})$/.exec(c.req.header(CLIENT_HEADER) ?? "");
  if (m && Number(m[1]) >= MIN_ANDROID_VERSION_CODE) {
    // 同一开发版本的旧包不识别离线到期和逐次陪护核对。补传、撤回和退出仍走原接口。
    if (offlineUpload || supportsGymSwaps(c) || c.req.header("x-yangxia-course") === "3") return;
    throw new AppError(426, "UPGRADE_REQUIRED", "请安装支持离线复核和逐次陪护核对的新版养夏，再联网取课。待传记录仍可同步。");
  }
  throw new AppError(426, "UPGRADE_REQUIRED", "请在原手机上更新养夏，不要卸载或清数据。更新后到「今天」核对待传记录和确认状态。", { minAndroidVersionCode: MIN_ANDROID_VERSION_CODE });
}

// 旧版把缩小的名单当成删除本地待传的依据。升级前不能下发新名单或课程。
// 保留原会话，升级后可核对身份。旧会话的补传另按档案授权校验。
export function requireIdentityClient(c: Context) {
  requireClientVersion(c);
  if (c.req.header("x-yangxia-identity") !== "1")
    throw new AppError(426, "UPGRADE_REQUIRED", "请先原位升级到支持账号与档案核对的养夏。请勿清除待传记录。");
}
