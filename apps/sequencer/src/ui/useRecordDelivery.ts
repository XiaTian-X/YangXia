import { useLayoutEffect, useRef, useState } from "preact/hooks";
import { download } from "../export/exporters.ts";
import type { DoneForm } from "./DoneView.tsx";

/** 分享取消不退回下载。分享面板关闭时，原记录页可能已经离开。 */
async function shareFile(blob: Blob, name: string): Promise<"shared" | "fallback" | "cancelled"> {
  try {
    const file = new File([blob], name, { type: "application/json" });
    if (!navigator.share || !navigator.canShare?.({ files: [file] })) return "fallback";
    await navigator.share({ files: [file], title: name });
    return "shared";
  } catch (e) {
    return (e as Error | null)?.name === "AbortError" ? "cancelled" : "fallback";
  }
}

/** 由 App 持有。切页能保留回执，但回退下载只能在原页面、原表单上发起。 */
export function useRecordDelivery(form: DoneForm | null, visible: boolean) {
  const [message, setMessage] = useState("");
  const [checking, setChecking] = useState(false);
  const [sending, setSending] = useState(false);
  const request = useRef<symbol | null>(null);
  const visit = useRef(0);
  const current = useRef(form);
  useLayoutEffect(() => { visit.current++; }, [visible]);
  useLayoutEffect(() => {
    current.current = form;
    setChecking(false);
    if (!form) setMessage("");
    else if (checking) setMessage("内容已修改，请重新下载或分享最新记录。");
  }, [form]);

  const stopWaiting = () => {
    request.current = null;
    setSending(false);
    setMessage("已停止等待。请先在接收端核对，未收到可重新下载。");
  };

  const send = async (share: boolean, blob: () => Blob, name: string) => {
    if (!form || request.current || current.current !== form) return;
    const id = Symbol();
    request.current = id;
    const page = visit.current;
    setSending(true);
    setMessage(share ? "正在打开系统分享…" : "正在准备下载…");
    try {
      const file = blob();
      const result = share ? await shareFile(file, name) : "download";
      if (id !== request.current) return;
      if (current.current !== form) {
        setMessage(result === "shared" ? "刚才分享的记录不含最新修改，请重新下载或分享。" : "内容已变化，请核对后重新下载。");
        return;
      }
      if (result === "cancelled") {
        setMessage("已取消分享，填写内容已保留。");
        return;
      }
      if (result === "fallback" && (page !== visit.current || document.hidden)) {
        setMessage("未能直接分享，填写内容已保留。请点下载按钮重试。");
        return;
      }
      if (result !== "shared") download(file, name);
      setChecking(true);
      setMessage(result === "shared" ? "已交给系统分享。请在接收端核对，导入档案后可查看。"
        : (result === "fallback" ? "无法直接分享，已改为下载。" : "已发起下载。") + "请在浏览器下载记录中核对，导入档案后可查看。");
    } catch {
      setMessage("未能下载练习记录，填写内容已保留。请重试。");
    } finally {
      if (id === request.current) {
        request.current = null;
        setSending(false);
      }
    }
  };

  return { message, sending, checking, send, stopWaiting };
}
