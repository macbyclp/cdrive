"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslations } from "next-intl";
import { diffLines } from "diff";
import { withBasePath } from "@/lib/basePath";
import { useToast } from "@/components/ToastProvider";

type ToolEvent = { tool: string; label: string };
type Msg = {
  id: string;
  role: "user" | "assistant";
  text: string;
  tools: ToolEvent[];
  proposals: string[];
  error?: string;
  streaming?: boolean;
};

type Proposal = {
  id: string;
  kind: "edit" | "create";
  name: string;
  summary: string | null;
  status: "PENDING" | "APPLIED" | "REJECTED";
  content: string;
  oldText: string | null;
  stale: boolean;
};

export function ClaudeLogo({ size = 22 }: { size?: number }) {
  // eslint-disable-next-line @next/next/no-img-element
  return <img src={withBasePath("/claude-logo.svg")} alt="" width={size} height={size} style={{ width: size, height: size, objectFit: "contain" }} />;
}

const uid = () => Math.random().toString(36).slice(2, 10);
const storageKey = (userId: string) => `cdrive-claude-chat-${userId}`;

/** Hafif Markdown: ``` kod blokları, `satır içi kod` ve **kalın** (HTML üretmez — XSS riski yok). */
function RichText({ text }: { text: string }) {
  const blocks = text.split(/```[a-zA-Z]*\n?/);
  return (
    <>
      {blocks.map((chunk, i) =>
        i % 2 === 1 ? (
          <pre
            key={i}
            className="my-2 max-h-56 overflow-auto rounded-xl p-2 text-xs"
            style={{ background: "var(--surface)", whiteSpace: "pre-wrap" }}
          >
            {chunk.replace(/\n$/, "")}
          </pre>
        ) : (
          <span key={i}>
            {chunk.split(/(\*\*[^*\n]+\*\*|`[^`\n]+`)/g).map((part, j) =>
              part.startsWith("**") && part.endsWith("**") && part.length > 4 ? (
                <strong key={j}>{part.slice(2, -2)}</strong>
              ) : part.startsWith("`") && part.endsWith("`") && part.length > 2 ? (
                <code key={j} className="rounded px-1 text-[0.85em]" style={{ background: "var(--surface)" }}>
                  {part.slice(1, -1)}
                </code>
              ) : (
                part
              )
            )}
          </span>
        )
      )}
    </>
  );
}

/** Öneri kartı: farkı gösterir, kullanıcı "Uygula" derse yeni sürüm olarak yazılır (Claude doğrudan yazmaz). */
function ProposalCard({ id, onApplied }: { id: string; onApplied: () => void }) {
  const t = useTranslations("claude");
  const toast = useToast();
  const [p, setP] = useState<Proposal | null>(null);
  const [busy, setBusy] = useState(false);
  const [open, setOpen] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    fetch(withBasePath(`/api/claude/proposals/${id}`))
      .then(async (r) => ({ ok: r.ok, d: await r.json().catch(() => ({})) }))
      .then(({ ok, d }) => {
        if (cancelled) return;
        if (ok) setP(d as Proposal);
        else setError(d.error ?? t("proposalLoadFailed"));
      })
      .catch(() => !cancelled && setError(t("proposalLoadFailed")));
    return () => {
      cancelled = true;
    };
  }, [id, t]);

  async function decide(action: "apply" | "reject") {
    setBusy(true);
    try {
      const res = await fetch(withBasePath(`/api/claude/proposals/${id}`), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action }),
      });
      const d = await res.json().catch(() => ({}));
      if (!res.ok) {
        setError(d.error ?? t("decideFailed"));
        return;
      }
      setP((cur) => (cur ? { ...cur, status: d.status } : cur));
      if (action === "apply") {
        toast(t("appliedToast", { name: d.name ?? p?.name ?? "" }), "success");
        onApplied();
      }
    } catch {
      setError(t("decideFailed"));
    } finally {
      setBusy(false);
    }
  }

  if (error && !p) {
    return (
      <div role="alert" className="rounded-xl border px-3 py-2 text-xs" style={{ borderColor: "var(--border)", color: "var(--danger)" }}>
        {error}
      </div>
    );
  }
  if (!p) return <div className="skeleton h-16 w-full" />;

  const parts = p.kind === "edit" && p.oldText !== null ? diffLines(p.oldText, p.content) : null;
  const added = parts ? parts.filter((x) => x.added).reduce((n, x) => n + (x.count ?? 0), 0) : p.content.split("\n").length;
  const removed = parts ? parts.filter((x) => x.removed).reduce((n, x) => n + (x.count ?? 0), 0) : 0;

  return (
    <div className="rounded-2xl border p-3 text-sm" style={{ borderColor: "var(--glass-line)", background: "var(--surface-muted)" }}>
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0">
          <div className="truncate font-semibold" style={{ color: "var(--text-primary)" }}>
            {p.kind === "create" ? t("newFile") : t("editFile")}: {p.name}
          </div>
          {p.summary && (
            <div className="mt-0.5 text-xs" style={{ color: "var(--text-secondary)" }}>
              {p.summary}
            </div>
          )}
          <div className="mt-1 text-xs" style={{ color: "var(--text-tertiary)" }}>
            +{added} {removed > 0 && <>/ −{removed}</>} {t("lines")}
          </div>
        </div>
        {p.status !== "PENDING" && (
          <span className="badge shrink-0">{p.status === "APPLIED" ? `✓ ${t("applied")}` : t("rejected")}</span>
        )}
      </div>

      {p.stale && p.status === "PENDING" && (
        <div className="mt-2 text-xs" style={{ color: "var(--danger)" }}>
          {t("stale")}
        </div>
      )}

      <button type="button" className="btn-ghost mt-2 !px-2 !py-1 text-xs" aria-expanded={open} onClick={() => setOpen((o) => !o)}>
        {open ? t("hideDiff") : t("showDiff")}
      </button>
      {open && (
        <pre
          className="mt-1 max-h-64 overflow-auto rounded-xl p-2 text-[11px] leading-relaxed"
          style={{ background: "var(--surface)", color: "var(--text-primary)", whiteSpace: "pre-wrap" }}
        >
          {parts
            ? parts.map((x, i) => (
                <span
                  key={i}
                  style={{
                    display: "block",
                    background: x.added ? "rgb(34 197 94 / 0.16)" : x.removed ? "rgb(239 68 68 / 0.16)" : "transparent",
                    opacity: x.added || x.removed ? 1 : 0.55,
                  }}
                >
                  {x.value.replace(/\n$/, "").split("\n").map((l) => `${x.added ? "+ " : x.removed ? "− " : "  "}${l}`).join("\n")}
                </span>
              ))
            : p.content}
        </pre>
      )}

      {error && (
        <div role="alert" className="mt-2 text-xs" style={{ color: "var(--danger)" }}>
          {error}
        </div>
      )}
      {p.status === "PENDING" && (
        <div className="mt-3 flex gap-2">
          <button type="button" className="btn-primary !px-3 !py-1.5 text-xs" disabled={busy || p.stale} aria-busy={busy} aria-label={t("applyNamed", { name: p.name })} onClick={() => decide("apply")}>
            {t("apply")}
          </button>
          <button type="button" className="btn-secondary !px-3 !py-1.5 text-xs" disabled={busy} aria-label={t("rejectNamed", { name: p.name })} onClick={() => decide("reject")}>
            {t("reject")}
          </button>
        </div>
      )}
    </div>
  );
}

const SIZE_KEY = "cdrive-claude-size";
const MIN_W = 340;
const MIN_H = 360;
const DEFAULT_W = 480;
const MARGIN = 24; // ekran kenarlarından toplam boşluk (üst+alt / sol+sağ)

/** Masaüstü panel boyutu; h === null "tam yükseklik" demek. Telefonda alttan açılan sayfa olduğu için kullanılmaz. */
type PanelSize = { w: number; h: number | null };

function readSize(): PanelSize {
  try {
    const v = JSON.parse(localStorage.getItem(SIZE_KEY) ?? "null");
    if (v && typeof v.w === "number") return { w: v.w, h: typeof v.h === "number" ? v.h : null };
  } catch {
    /* depolama kapalı/bozuksa varsayılan boyut */
  }
  return { w: DEFAULT_W, h: null };
}

/** Claude yardımcısı paneli — sağda cam çekmece (telefonda alttan açılan sayfa). Masaüstünde kenarlardan boyutlandırılabilir. */
export default function ClaudePanel({ userId, onClose }: { userId: string; onClose: () => void }) {
  const t = useTranslations("claude");
  const [messages, setMessages] = useState<Msg[]>(() => {
    try {
      const raw = sessionStorage.getItem(storageKey(userId));
      return raw ? (JSON.parse(raw) as Msg[]).map((m) => ({ ...m, streaming: false })) : [];
    } catch {
      return [];
    }
  });
  const [input, setInput] = useState("");
  const [busy, setBusy] = useState(false);
  const [configured, setConfigured] = useState<boolean | null>(null);
  const [reason, setReason] = useState<string | null>(null);
  const abortRef = useRef<AbortController | null>(null);

  // --- Boyutlandırma (yalnız masaüstü): sol kenar = genişlik, üst kenar = yükseklik, sol-üst köşe = ikisi ---
  const [size, setSize] = useState<PanelSize>(readSize);
  const sizeRef = useRef(size);
  const [desktop, setDesktop] = useState(() => typeof window !== "undefined" && window.matchMedia("(min-width: 640px)").matches);
  const [, bump] = useState(0);
  useEffect(() => {
    const mq = window.matchMedia("(min-width: 640px)");
    const on = () => {
      setDesktop(mq.matches);
      bump((n) => n + 1); // pencere küçüldüyse panel ekrandan taşmasın diye yeniden hesapla
    };
    mq.addEventListener("change", on);
    window.addEventListener("resize", on);
    return () => {
      mq.removeEventListener("change", on);
      window.removeEventListener("resize", on);
    };
  }, []);
  const clampW = (w: number) => Math.max(MIN_W, Math.min(w, window.innerWidth - MARGIN));
  const clampH = (h: number) => Math.max(MIN_H, Math.min(h, window.innerHeight - MARGIN));
  const curW = typeof window === "undefined" ? size.w : clampW(size.w);
  const curH = typeof window === "undefined" ? 0 : size.h === null ? window.innerHeight - MARGIN : clampH(size.h);

  const commit = (next: PanelSize) => {
    sizeRef.current = next;
    setSize(next);
  };
  const persist = () => {
    try {
      localStorage.setItem(SIZE_KEY, JSON.stringify(sizeRef.current));
    } catch {
      /* boyut yalnızca bu açılışta kalır */
    }
  };
  const resetSize = () => {
    commit({ w: DEFAULT_W, h: null });
    try {
      localStorage.removeItem(SIZE_KEY);
    } catch {
      /* yok say */
    }
  };
  const startDrag = (mode: "w" | "h" | "both") => (e: React.PointerEvent<HTMLElement>) => {
    e.preventDefault();
    const el = e.currentTarget;
    el.setPointerCapture(e.pointerId);
    const startX = e.clientX;
    const startY = e.clientY;
    const baseW = curW;
    const baseH = curH;
    const keepH = size.h;
    const move = (ev: PointerEvent) =>
      commit({
        w: mode === "h" ? baseW : clampW(baseW + (startX - ev.clientX)),
        h: mode === "w" ? keepH : clampH(baseH + (startY - ev.clientY)),
      });
    const up = () => {
      el.removeEventListener("pointermove", move);
      el.removeEventListener("pointerup", up);
      el.removeEventListener("pointercancel", up);
      persist();
    };
    el.addEventListener("pointermove", move);
    el.addEventListener("pointerup", up);
    el.addEventListener("pointercancel", up);
  };
  const nudge = (e: React.KeyboardEvent, axis: "w" | "h") => {
    const step = e.shiftKey ? 80 : 24;
    const grow = axis === "w" ? e.key === "ArrowLeft" : e.key === "ArrowUp";
    const shrink = axis === "w" ? e.key === "ArrowRight" : e.key === "ArrowDown";
    if (!grow && !shrink) return;
    e.preventDefault();
    const d = grow ? step : -step;
    commit(axis === "w" ? { w: clampW(curW + d), h: size.h } : { w: curW, h: clampH(curH + d) });
    persist();
  };
  const endRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const panelRef = useRef<HTMLElement>(null);

  // Açılışta odağı mesaj kutusuna al; kapanınca odağı paneli açan öğeye geri ver.
  useEffect(() => {
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    inputRef.current?.focus();
    return () => {
      if (opener && opener.isConnected) opener.focus();
    };
  }, []);
  // Claude yapılandırılmamışsa mesaj kutusu devre dışıdır; odak panelde kalsın (Escape çalışsın).
  useEffect(() => {
    if (configured === false) panelRef.current?.focus();
  }, [configured]);
  const messagesRef = useRef(messages);

  useEffect(() => {
    messagesRef.current = messages;
    try {
      sessionStorage.setItem(storageKey(userId), JSON.stringify(messages.slice(-40)));
    } catch {
      /* depolama kapalıysa sohbet yalnızca bu açılışta kalır */
    }
  }, [messages, userId]);

  useEffect(() => {
    endRef.current?.scrollIntoView({ block: "end" });
  }, [messages]);

  useEffect(() => {
    let cancelled = false;
    fetch(withBasePath("/api/claude/chat"))
      .then((r) => r.json())
      .then((d) => {
        if (cancelled) return;
        setConfigured(!!d.configured);
        setReason(d.reason ?? null);
      })
      .catch(() => !cancelled && setConfigured(false));
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && !e.defaultPrevented && onClose();
    document.addEventListener("keydown", onKey);
    return () => {
      cancelled = true;
      document.removeEventListener("keydown", onKey);
    };
  }, [onClose]);

  const patchLast = useCallback((fn: (m: Msg) => Msg) => {
    setMessages((prev) => (prev.length ? [...prev.slice(0, -1), fn(prev[prev.length - 1])] : prev));
  }, []);

  async function send() {
    const text = input.trim();
    if (!text || busy) return;
    const history = messagesRef.current
      .filter((m) => m.text)
      .slice(-12)
      .map((m) => ({ role: m.role, content: m.text }));
    setInput("");
    setBusy(true);
    setMessages((prev) => [
      ...prev,
      { id: uid(), role: "user", text, tools: [], proposals: [] },
      { id: uid(), role: "assistant", text: "", tools: [], proposals: [], streaming: true },
    ]);
    const ac = new AbortController();
    abortRef.current = ac;
    try {
      const res = await fetch(withBasePath("/api/claude/chat"), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ message: text, history }),
        signal: ac.signal,
      });
      if (!res.ok || !res.body) {
        const d = await res.json().catch(() => ({}));
        patchLast((m) => ({ ...m, streaming: false, error: d.error ?? t("failed") }));
        return;
      }
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buf = "";
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
        let i;
        while ((i = buf.indexOf("\n\n")) >= 0) {
          const chunk = buf.slice(0, i);
          buf = buf.slice(i + 2);
          const line = chunk.split("\n").find((l) => l.startsWith("data: "));
          if (!line) continue;
          let ev: { type: string; text?: string; tool?: string; label?: string; id?: string; message?: string };
          try {
            ev = JSON.parse(line.slice(6));
          } catch {
            continue;
          }
          if (ev.type === "text" && ev.text) patchLast((m) => ({ ...m, text: m.text ? `${m.text}\n\n${ev.text}` : ev.text! }));
          else if (ev.type === "tool" && ev.tool) patchLast((m) => ({ ...m, tools: [...m.tools, { tool: ev.tool!, label: ev.label ?? "" }] }));
          else if (ev.type === "proposal" && ev.id) patchLast((m) => ({ ...m, proposals: [...m.proposals, ev.id!] }));
          else if (ev.type === "error") patchLast((m) => ({ ...m, error: ev.message ?? t("failed") }));
        }
      }
    } catch (e) {
      if ((e as Error).name !== "AbortError") patchLast((m) => ({ ...m, error: t("failed") }));
    } finally {
      patchLast((m) => ({ ...m, streaming: false }));
      setBusy(false);
      abortRef.current = null;
    }
  }

  function stop() {
    abortRef.current?.abort();
  }

  function reset() {
    abortRef.current?.abort();
    setMessages([]);
  }

  const filesChanged = () => window.dispatchEvent(new Event("cdrive:files-changed"));

  return (
    <div
      className="fixed inset-0 z-40 sm:inset-auto sm:bottom-3 sm:right-3"
      style={desktop ? { width: curW, height: curH } : undefined}
      role="dialog"
      aria-modal="false"
      aria-label="Claude"
    >
      {/* Boyutlandırma tutamaçları (yalnız masaüstü): sol kenar, üst kenar, sol-üst köşe. Çift tıkla: sıfırla. */}
      <div
        role="separator"
        aria-orientation="vertical"
        aria-label={t("resize")}
        title={t("resize")}
        tabIndex={0}
        onPointerDown={startDrag("w")}
        onDoubleClick={resetSize}
        onKeyDown={(e) => nudge(e, "w")}
        className="group absolute -left-2 bottom-8 top-8 z-10 hidden w-4 cursor-ew-resize touch-none outline-none sm:block"
      >
        <span className="absolute left-1.5 top-1/2 h-14 w-1 -translate-y-1/2 rounded-full opacity-0 transition-opacity group-hover:opacity-70 group-focus-visible:opacity-100" style={{ background: "var(--text-tertiary)" }} />
      </div>
      <div
        role="separator"
        aria-orientation="horizontal"
        aria-label={t("resize")}
        title={t("resize")}
        tabIndex={0}
        onPointerDown={startDrag("h")}
        onDoubleClick={resetSize}
        onKeyDown={(e) => nudge(e, "h")}
        className="group absolute -top-2 left-8 right-8 z-10 hidden h-4 cursor-ns-resize touch-none outline-none sm:block"
      >
        <span className="absolute left-1/2 top-1.5 h-1 w-14 -translate-x-1/2 rounded-full opacity-0 transition-opacity group-hover:opacity-70 group-focus-visible:opacity-100" style={{ background: "var(--text-tertiary)" }} />
      </div>
      <div
        aria-hidden="true"
        title={t("resize")}
        onPointerDown={startDrag("both")}
        onDoubleClick={resetSize}
        className="absolute -left-2 -top-2 z-10 hidden h-8 w-8 cursor-nwse-resize touch-none sm:block"
      />
      <button
        type="button"
        aria-label={t("close")}
        onClick={onClose}
        className="absolute inset-0 h-full w-full sm:hidden"
        style={{ background: "rgb(8 10 14 / 0.32)" }}
      />
      <section
        ref={panelRef}
        tabIndex={-1}
        className="glass-strong absolute inset-x-0 bottom-0 top-10 flex flex-col overflow-hidden rounded-t-[1.9rem] border outline-none sm:inset-0 sm:rounded-[1.9rem]"
        style={{ borderColor: "var(--glass-line)", paddingBottom: "var(--safe-bottom)" }}
      >
        <header className="flex items-center gap-2 px-4 py-3" style={{ borderBottom: "1px solid var(--border)" }}>
          <ClaudeLogo size={24} />
          <h2 className="text-base font-semibold" style={{ color: "var(--text-primary)" }}>
            Claude
          </h2>
          <span className="badge">{t("beta")}</span>
          <div className="ml-auto flex items-center gap-1">
            <button type="button" className="btn-ghost" onClick={reset} disabled={messages.length === 0} title={t("newChat")}>
              {t("newChat")}
            </button>
            <button type="button" className="btn-ghost" onClick={onClose} aria-label={t("close")}>
              <span aria-hidden="true">✕</span>
            </button>
          </div>
        </header>

        <div
          role="log"
          aria-live="polite"
          aria-relevant="additions text"
          aria-busy={busy}
          aria-label={t("messagesLabel")}
          className="min-h-0 flex-1 space-y-3 overflow-y-auto px-4 py-3"
        >
          {configured === false && (
            <p role="status" className="rounded-2xl p-3 text-sm" style={{ background: "var(--surface-muted)", color: "var(--text-secondary)" }}>
              {t(reason === "disabled" ? "disabled" : reason === "role" ? "roleDenied" : reason === "quota" ? "quotaReached" : "notConfigured")}
            </p>
          )}
          {configured && messages.length === 0 && (
            <div className="space-y-2 pt-2 text-sm" style={{ color: "var(--text-secondary)" }}>
              <p>{t("intro")}</p>
              <ul className="space-y-1.5">
                {[t("example1"), t("example2"), t("example3")].map((ex) => (
                  <li key={ex}>
                    <button
                      type="button"
                      className="w-full rounded-xl px-3 py-2 text-left text-sm"
                      style={{ background: "var(--surface-muted)", color: "var(--text-primary)" }}
                      onClick={() => setInput(ex)}
                    >
                      {ex}
                    </button>
                  </li>
                ))}
              </ul>
            </div>
          )}

          {messages.map((m) => (
            <div key={m.id} className={m.role === "user" ? "flex justify-end" : "flex justify-start"}>
              <div className={m.role === "user" ? "max-w-[85%]" : "w-full"}>
                {m.role === "user" ? (
                  <div className="rounded-2xl rounded-br-md px-3.5 py-2 text-sm" style={{ background: "var(--accent)", color: "var(--accent-foreground)", whiteSpace: "pre-wrap" }}>
                    {m.text}
                  </div>
                ) : (
                  <div className="space-y-2">
                    {m.tools.length > 0 && (
                      <div className="flex flex-wrap gap-1.5">
                        {m.tools.map((tl, i) => (
                          <span key={i} className="badge">
                            {t(`tool.${tl.tool}`)}
                            {tl.label ? `: ${tl.label}` : ""}
                          </span>
                        ))}
                      </div>
                    )}
                    {m.text && (
                      <div className="rounded-2xl rounded-bl-md px-3.5 py-2 text-sm" style={{ background: "var(--surface-muted)", color: "var(--text-primary)", whiteSpace: "pre-wrap" }}>
                        <RichText text={m.text} />
                      </div>
                    )}
                    {m.streaming && !m.text && (
                      <div className="text-sm" style={{ color: "var(--text-tertiary)" }}>
                        {t("thinking")}
                      </div>
                    )}
                    {m.proposals.map((pid) => (
                      <ProposalCard key={pid} id={pid} onApplied={filesChanged} />
                    ))}
                    {m.error && (
                      <div role="alert" className="rounded-xl px-3 py-2 text-xs" style={{ background: "var(--surface-muted)", color: "var(--danger)" }}>
                        {m.error}
                      </div>
                    )}
                  </div>
                )}
              </div>
            </div>
          ))}
          <div ref={endRef} />
        </div>

        <form
          className="flex items-end gap-2 p-3"
          style={{ borderTop: "1px solid var(--border)" }}
          onSubmit={(e) => {
            e.preventDefault();
            void send();
          }}
        >
          <textarea
            ref={inputRef}
            aria-label={t("inputLabel")}
            className="input !rounded-2xl"
            rows={1}
            style={{ resize: "none", maxHeight: "8rem" }}
            placeholder={t("placeholder")}
            value={input}
            maxLength={4000}
            disabled={configured === false}
            onChange={(e) => {
              setInput(e.target.value);
              e.target.style.height = "auto";
              e.target.style.height = `${Math.min(e.target.scrollHeight, 128)}px`;
            }}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
                e.preventDefault();
                void send();
              }
            }}
          />
          {busy ? (
            <button type="button" className="btn-secondary" onClick={stop} aria-label={t("stop")}>
              {t("stop")}
            </button>
          ) : (
            <button type="submit" className="btn-primary" aria-label={t("send")} disabled={!input.trim() || configured === false}>
              {t("send")}
            </button>
          )}
        </form>
      </section>
    </div>
  );
}
