// 准备过程中跨龄、换版，或代管人选择以后确认时，请本人当面补齐必要的告知。
import { useEffect, useState } from "preact/hooks";
import type { IntakeForm, IntakeAnswers } from "@yangxia/course-core";
import { ConsentReader } from "../components/ConsentReader.tsx";
import { apiRequest, formatApiError } from "../lib/api.ts";
import type { ConsentSeen, Receipts, SavedPreparation } from "../lib/preparation.ts";
import type { ConsentNotice } from "../types.ts";

export function ConfirmPreparation({
  saved,
  onConfirmed,
}: {
  saved: Pick<
    SavedPreparation,
    "input" | "code" | "age" | "newAge" | "product" | "receipts" | "consents" | "isManaged" | "memberUserId"
  >;
  onConfirmed: (next: ConsentSeen[], tokens: Receipts, answers: IntakeAnswers) => void;
}) {
  const { code, memberUserId, isManaged } = saved;
  const age = saved.newAge ?? saved.age;
  const [receipts, setReceipts] = useState(saved.receipts);
  const [consents, setConsents] = useState(saved.consents);
  const [answers, setAnswers] = useState(saved.input.answers);
  const [plans, setPlans] = useState<IntakeForm["products"]>();
  const [notice, setNotice] = useState<ConsentNotice>();
  const [readError, setReadError] = useState("");
  const [retry, setRetry] = useState(0);
  const [checked, setChecked] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const health = !receipts.health;
  const product = saved.newAge ? answers.product : saved.product;
  const kind = health ? "健康信息" : "风险告知";
  const choosing = !health && !product;
  const reading = choosing ? "当前阶段的成品" : health ? "健康信息告知" : "安全须知";

  useEffect(() => {
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(20000)]);
    setPlans(undefined);
    setNotice(undefined);
    setReadError("");
    setError("");
    setChecked(false);
    const q = new URLSearchParams({ kind, age, audience: "本人" });
    if (health) q.set("preparation", "1");
    else if (product) q.set("product", product);
    const run = async () => {
      if (choosing) {
        const { form } = await apiRequest<{ form: IntakeForm }>("/api/intake/form", { method: "POST", body: answers, signal });
        if (!form?.products?.length) throw new Error("没有可选的成品，请核对计划模板。");
        if (!controller.signal.aborted) setPlans(form.products);
      } else {
        const r = await apiRequest<{ notice: ConsentNotice }>("/api/consents/notice?" + q, { signal });
        if (r.notice?.kind !== kind || !r.notice.version || !r.notice.text) throw new Error("告知内容不完整。");
        if (!controller.signal.aborted) setNotice(r.notice);
      }
    };
    void run().catch((err) => {
      if (!controller.signal.aborted) setReadError(formatApiError(err));
    });
    return () => controller.abort();
  }, [health, product, age, retry]);

  const confirm = async () => {
    if (!checked || busy || !notice || kind !== notice.kind) return;
    setBusy(true);
    setError("");
    const consent: ConsentSeen = { kind, by: "本人", seenVersion: notice.version, inPerson: isManaged };
    try {
      const { receipt } = await apiRequest<{ receipt: string }>("/api/intake/receipt", {
        method: "POST",
        body: {
          code,
          age,
          memberUserId,
          isManaged,
          timezone: saved.input.timezone,
          consent,
          ...(!health ? { product, health: receipts.health } : {}),
        },
      });
      const next = [...consents.filter((c) => c.kind !== kind), consent];
      if (health) {
        setConsents(next);
        setReceipts({ health: receipt });
      } else onConfirmed(next, { ...receipts, risk: receipt }, answers);
    } catch (e) {
      setError(formatApiError(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <section class="section stack">
      {saved.newAge && <p class="notice plain">已到 40–64 岁阶段。请重新核对告知、选择本阶段成品并完成筛查。</p>}
      {error && (
        <p class="notice danger" role="alert">
          {error}
        </p>
      )}
      {readError ? (
        <div class="notice danger" role="alert">
          未能读取{reading}。{readError}
          <button type="button" class="btn small" onClick={() => setRetry((n) => n + 1)}>
            重新读取
          </button>
        </div>
      ) : (
        (choosing ? !plans : notice?.kind !== kind) && (
          <p class="muted" role="status">
            正在读取{reading}…
          </p>
        )
      )}
      {choosing ? (
        <>
          <h2>选择当前阶段的成品</h2>
          {plans?.map((p) => (
            <button
              key={p.name}
              class="btn"
              onClick={() => setAnswers({ ...answers, product: p.name, venue: p.venue, direct: false })}
            >
              {p.name}
            </button>
          ))}
        </>
      ) : (
        notice &&
        notice.kind === kind && (
          <>
            <h2>{health ? "重新阅读健康信息告知" : product + " · 安全须知"}</h2>
            <ConsentReader
              notice={notice}
              checked={checked}
              onChange={setChecked}
              disabled={busy}
              label={health ? "本人已阅读并同意处理健康信息" : "本人已阅读并同意本成品的安全须知"}
              hint={isManaged ? "请使用者本人在场阅读并自行勾选" : "由本人亲自确认"}
            />
            <button class="btn primary" disabled={!checked || busy} onClick={() => void confirm()}>
              确认并继续
            </button>
          </>
        )
      )}
    </section>
  );
}
