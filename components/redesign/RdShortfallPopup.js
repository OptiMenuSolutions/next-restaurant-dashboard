// components/redesign/RdShortfallPopup.js
// "Used more than on record" (SO_OverG1 and SO_OverPhone1). Shows the
// biggest unanswered shortfall from the newest night: an ingredient that
// sales used more of than inventory had. The owner says what happened;
// the answer is saved and the nights it was holding can settle.
import { useEffect, useMemo, useState } from "react";
import Link from "next/link";
import supabase from "../../lib/supabaseClient";
import { C } from "./RdChrome";
import { useIsPhone } from "./RdDashboard";
import styles from "./RdDashboard.module.css";
import { shortDay } from "../../lib/valueDashboard";
import { pickShortfall } from "../../lib/rdDashboardAdapters";

const LATER_KEY = "om_shortfall_later";

function qty(n, unit) {
  const r = Math.round(Number(n) * 10) / 10;
  return `${r.toLocaleString("en-US")}${unit ? " " + unit : ""}`;
}

const btn = (kind) => ({
  border: 0, margin: 0, font: "inherit", cursor: "pointer", height: 40, padding: kind === "link" ? "0 10px" : "0 18px", borderRadius: 999, fontSize: 14, fontWeight: 700,
  background: kind === "dark" ? C.text : kind === "light" ? "var(--rd-surface, #fff)" : "none",
  color: kind === "dark" ? "var(--rd-surface, #fff)" : kind === "link" ? C.body : C.text,
  boxShadow: kind === "light" ? "inset 0 0 0 1.5px #c8d0d2" : "none",
});

export default function RdShortfallPopup({ shortfalls, greetingName, today, onAnswered }) {
  const pick = useMemo(() => pickShortfall(shortfalls), [shortfalls]);
  const phone = useIsPhone();
  const [step, setStep] = useState("ask");
  const [open, setOpen] = useState(false);
  const [saving, setSaving] = useState(false);
  const [err, setErr] = useState("");

  // "Ask me tomorrow" hides it until the restaurant's next day.
  useEffect(() => {
    if (!pick || !today) return;
    let later = "";
    try { later = localStorage.getItem(LATER_KEY) || ""; } catch {}
    setOpen(later !== today);
    setStep("ask");
  }, [pick, today]);

  if (!pick || !open) return null;
  const s = pick.main;
  const name = s.name || "this ingredient";
  const lower = name.toLowerCase();
  const night = s.date === today ? "today" : shortDay(s.date);
  const onRecordPct = s.used > 0 ? Math.max(0, Math.min(100, (s.onRecord / s.used) * 100)) : 0;

  const later = () => { try { localStorage.setItem(LATER_KEY, today); } catch {} setOpen(false); };

  async function answer(a, then) {
    setSaving(true); setErr("");
    try {
      const { data: { session } } = await supabase.auth.getSession();
      const all = [s, ...pick.others];
      for (const x of a === "count_off" ? all : [s]) {
        const res = await fetch("/api/client/value-shortfall-answer", {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${session?.access_token}` },
          body: JSON.stringify({ key: x.key, date: x.date, answer: a }),
        });
        if (!res.ok) throw new Error(String(res.status));
      }
      setOpen(false);
      if (onAnswered) onAnswered();
      if (then) then();
    } catch {
      setErr("That didn’t save. Try again.");
    } finally {
      setSaving(false);
    }
  }

  const sheet = phone
    ? { position: "fixed", left: 0, right: 0, bottom: 0, maxHeight: "92dvh", overflowY: "auto", background: "var(--rd-surface, #fff)", borderRadius: "22px 22px 0 0", padding: "22px 18px calc(22px + env(safe-area-inset-bottom,0px))", boxShadow: "0 -18px 40px rgba(17,24,25,0.2)", animation: "rd-sheet-up .28s cubic-bezier(.25,.8,.35,1) both" }
    : { position: "relative", width: 580, maxWidth: "calc(100vw - 40px)", maxHeight: "calc(100dvh - 60px)", overflowY: "auto", background: "var(--rd-surface, #fff)", borderRadius: 20, boxShadow: "0 30px 80px rgba(17,24,25,0.3)", padding: "28px 30px 24px" };
  const h2 = { fontSize: phone ? 22 : 25, fontWeight: 800, letterSpacing: "-0.025em", lineHeight: 1.2, marginTop: 4 };
  const p = { fontSize: 15, lineHeight: 1.55, color: C.body, marginTop: 8 };
  const option = { display: "block", width: "100%", textAlign: "left", border: "1px solid " + C.line, background: "var(--rd-surface, #fff)", borderRadius: 14, padding: "14px 16px", marginTop: 10, cursor: "pointer", font: "inherit", color: C.text };

  return (
    <div className={styles.shortfall} style={{ position: "fixed", inset: 0, background: "rgba(17,24,25,0.42)", display: "flex", alignItems: phone ? "flex-end" : "center", justifyContent: "center", zIndex: 400 }}>
      <section role="dialog" aria-modal="true" aria-labelledby="ov-title" style={sheet}>
        <button type="button" onClick={later} aria-label="Close, ask me tomorrow" style={{ position: "absolute", top: 14, right: 14, width: 36, height: 36, borderRadius: "50%", border: 0, background: "none", color: C.muted, fontSize: 15, cursor: "pointer" }}>✕</button>

        {step === "ask" && (
          <>
            {greetingName && <div style={{ fontSize: 13, fontWeight: 800, color: "var(--rd-amber-ink, #9a6b12)" }}>{greetingName}</div>}
            <h2 id="ov-title" style={h2}>Did a delivery of {lower} come in that we don’t have?</h2>
            <p style={p}>Sales on {night} used {qty(s.used, s.unit)} of {lower}, but your inventory only had {qty(s.onRecord, s.unit)}. That’s {qty(s.missing, s.unit)} more than we have on record. If an invoice is missing, upload it and the numbers fix themselves.</p>
            <div style={{ marginTop: 18 }}>
              <div style={{ display: "flex", justifyContent: "space-between", fontSize: 13, fontWeight: 800, gap: 10 }}><span>{name}, {night}</span><span>{qty(s.used, s.unit)} used</span></div>
              <div style={{ display: "flex", height: 16, borderRadius: 8, overflow: "hidden", marginTop: 8, background: "#f3f6f6" }}>
                <span style={{ width: onRecordPct + "%", background: C.accentDeep }} />
                <span style={{ flex: 1, background: "repeating-linear-gradient(135deg,#e9b949 0 6px,#f4d58d 6px 12px)" }} />
              </div>
              <div style={{ display: "flex", justifyContent: "space-between", gap: 10, marginTop: 7, fontSize: 12.5, fontWeight: 700 }}><span style={{ color: C.accentDeep }}>{qty(s.onRecord, s.unit)} on record</span><span style={{ color: "var(--rd-amber-ink, #9a6b12)" }}>{qty(s.missing, s.unit)} not on record</span></div>
            </div>
            {pick.others.length > 0 && (
              <div style={{ marginTop: 16, background: "var(--rd-tinted, #f5f7f7)", borderRadius: 12, padding: "12px 14px", fontSize: 13.5, lineHeight: 1.5, color: C.body }}>
                Also over that night: {pick.others.slice(0, 3).map((o) => `${o.name} by ${qty(o.missing, o.unit)}`).join(", ")}{pick.others.length > 3 ? `, and ${pick.others.length - 3} more` : ""}.
              </div>
            )}
            <div style={{ display: "flex", alignItems: "center", gap: 10, marginTop: 22, flexWrap: "wrap" }}>
              <button type="button" onClick={() => setStep("upload")} style={btn("dark")}>Upload the invoice</button>
              <button type="button" onClick={() => setStep("other")} style={btn("light")}>It wasn’t a delivery</button>
              <span style={{ flex: 1 }} />
              <button type="button" onClick={later} style={btn("link")}>Ask me tomorrow</button>
            </div>
          </>
        )}

        {step === "upload" && (
          <>
            <button type="button" onClick={() => setStep("ask")} style={{ ...btn("link"), height: 36, padding: "0 4px", marginLeft: -4, color: C.accentDeep, fontWeight: 800 }}>‹ Back</button>
            <h2 id="ov-title" style={h2}>Upload the missing invoice</h2>
            <p style={p}>Add it on the Invoices page. We read it and add what came in to your inventory. Tomorrow morning the numbers catch up, and if anything is still missing we’ll ask again.</p>
            <p style={{ fontSize: 13, color: C.faint, marginTop: 12 }}>Got it on paper? Snap it with the OptiMenu scanner app on your phone and it lands there too.</p>
            <div style={{ display: "flex", gap: 10, marginTop: 20, flexWrap: "wrap" }}>
              <Link href="/client/invoices" onClick={later} style={{ ...btn("dark"), display: "inline-flex", alignItems: "center" }}>Go to Invoices</Link>
            </div>
          </>
        )}

        {step === "other" && (
          <>
            <button type="button" onClick={() => setStep("ask")} style={{ ...btn("link"), height: 36, padding: "0 4px", marginLeft: -4, color: C.accentDeep, fontWeight: 800 }}>‹ Back</button>
            <h2 id="ov-title" style={h2}>What happened instead?</h2>
            <p style={p}>Pick the closest one and we’ll set the numbers straight.</p>
            <button type="button" disabled={saving} onClick={() => answer("bought_elsewhere")} style={option}>
              <div style={{ fontSize: 15, fontWeight: 800 }}>We bought some somewhere else</div>
              <div style={{ fontSize: 13.5, color: C.muted, marginTop: 3 }}>A store run or another supplier. Add the receipt on the Invoices page so it’s on record.</div>
            </button>
            <button type="button" disabled={saving} onClick={() => answer("count_off")} style={option}>
              <div style={{ fontSize: 15, fontWeight: 800 }}>Our count was off</div>
              <div style={{ fontSize: 13.5, color: C.muted, marginTop: 3 }}>Count {lower}{pick.others.length ? " and the others" : ""} on your next inventory count so the numbers start fresh.</div>
            </button>
            <button type="button" disabled={saving} onClick={() => answer("recipes_differ", () => { window.location.href = "/client/recipes"; })} style={option}>
              <div style={{ fontSize: 15, fontWeight: 800 }}>The recipes use less than OptiMenu thinks</div>
              <div style={{ fontSize: 13.5, color: C.muted, marginTop: 3 }}>If a dish really uses less {lower} than its recipe says, fix the recipe and this goes away.</div>
            </button>
          </>
        )}
        {err && <div role="alert" style={{ marginTop: 12, fontSize: 13.5, fontWeight: 700, color: C.red }}>{err}</div>}
      </section>
    </div>
  );
}