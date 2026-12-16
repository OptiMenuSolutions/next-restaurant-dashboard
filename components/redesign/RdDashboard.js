// components/redesign/RdDashboard.js
// The redesigned dashboard (SO_Desk1440 and SO_Phone390 on the Signed off
// (final) page). Presentational: pages/client/dashboard.js loads the data
// and passes it in already shaped by lib/rdDashboardAdapters.js and
// lib/valueDashboard.js.
//
// Desktop keeps the page in the viewport and scrolls overflowing card content.
// The stacked layout scrolls vertically and the picks can swipe horizontally.
import layout from "./RdDashboard.module.css";
import { createContext, useContext, useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { C, MONO, card, u, RdShell, RdHeader, RdPhoneHeader, RdError, serversViewHref, rdUser } from "./RdChrome";
import { buildCalendar, defaultNight, nightTicket, newlySettled, shortDay, GREEN } from "../../lib/valueDashboard";
import { scoreBar, tapTime } from "../../lib/rdDashboardAdapters";

const AMBER = "var(--rd-amber-ink, #9a6b12)", AMBER_BG = "var(--rd-soft-amber, #fbf3e2)", GREEN_BG = "var(--rd-soft-green, #eaf3ec)";

export function useIsPhone() {
  const [phone, setPhone] = useState(false);
  useEffect(() => {
    const mq = window.matchMedia("(max-width: 1159px), (max-height: 599px)");
    const on = () => setPhone(mq.matches);
    on();
    mq.addEventListener("change", on);
    return () => mq.removeEventListener("change", on);
  }, []);
  return phone;
}

// Dashboard design units stay constant as the grid resizes.
const Ctx = createContext({ phone: false, S: u });
const useS = () => useContext(Ctx);

// A card that keeps to the space it is given on desktop.
function Card({ tint, style, children }) {
  const { phone, S } = useS();
  return (
    <section style={{ ...card, borderRadius: phone ? 16 : S(16), background: tint ? "var(--rd-tinted, #f5f7f7)" : "var(--rd-surface, #fff)", display: "flex", flexDirection: "column", minWidth: 0, minHeight: 0, overflow: "hidden", ...style, ...(phone ? {} : { paddingInline: "var(--card-x)", paddingBlock: "var(--card-y)" }) }}>
      {children}
    </section>
  );
}

// Keep the heading and actions outside the scrolling list.
function Scroll({ children, style }) {
  return <div style={{ flex: 1, minHeight: 0, overflowY: "auto", ...style }}>{children}</div>;
}

/* ── Tonight's picks ─────────────────────────────────────────────── */

const ZIGZAG = (() => {
  const pts = ["0 0", "100% 0", "100% calc(100% - 9px)"];
  for (let i = 56; i >= 0; i -= 1) pts.push(`${((i * 100) / 56).toFixed(3)}% ${i % 2 ? "100%" : "calc(100% - 9px)"}`);
  return `polygon(${pts.join(",")})`;
})();

function Ticket({ t, flipped, onFlip }) {
  const { phone, S } = useS();
  const displayPlates = t.extra ? t.plates : t.forecastLabel;
  const plateUnit = displayPlates === 1 || displayPlates === "<1" ? "plate" : "plates";
  const foot = (label) => (
    <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: S(8), paddingTop: S(10), borderTop: "1px solid " + C.lineSoft, flex: "none" }}>
      <span style={{ fontSize: S(14), color: C.body, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>
        {t.margin ? <><b style={{ color: C.text }}>{t.margin}</b> margin</> : "Margin not worked out yet"}
        {t.perPlate && <> · <b style={{ color: C.text }}>{t.perPlate}</b> a plate</>}
      </span>
      {t.recipe.length > 0 && (
        <button type="button" onClick={onFlip} aria-expanded={flipped} style={{ border: 0, background: "none", minHeight: phone ? 44 : 32, padding: `${S(4)} 0`, font: "inherit", fontSize: S(14), fontWeight: 700, color: C.body, cursor: "pointer", whiteSpace: "nowrap" }}>{label}</button>
      )}
    </div>
  );
  return (
    <div style={{ position: "relative", paddingTop: S(10), display: "flex", flexDirection: "column", minHeight: 0, scrollSnapAlign: phone ? "center" : undefined }}>
      <span aria-hidden="true" style={{ position: "absolute", top: -2, left: "50%", marginLeft: -24, width: 48, height: S(16), borderRadius: 5, background: "var(--rd-line, #dfe5e6)", zIndex: 2 }} />
      <div style={{ flex: 1, minHeight: 0, display: "flex", filter: "drop-shadow(0 0 0.6px rgba(17,24,25,0.35)) drop-shadow(0 10px 14px rgba(17,24,25,0.09))" }}>
        <article style={{ background: "var(--rd-surface, #fff)", borderTop: "4px solid " + t.line, borderRadius: "16px 16px 0 0", flex: 1, minHeight: phone ? 300 : 0, padding: "var(--ticket-pad)", display: "flex", flexDirection: "column", clipPath: ZIGZAG, overflow: "hidden" }}>
          <span style={{ fontFamily: MONO, fontSize: S(11.5), fontWeight: 500, letterSpacing: "0.12em", textTransform: "uppercase", color: t.color }}>{t.label}</span>
          <h3 style={{ fontSize: S(21), fontWeight: 800, letterSpacing: "-0.025em", marginTop: S(5), lineHeight: 1.2, overflowWrap: "anywhere", flexShrink: 0 }}>{t.title}</h3>
          {!flipped ? (
            <div style={{ flex: 1, minHeight: 0, display: "flex", flexDirection: "column" }}>
              <div style={{ flex: 1, minHeight: 0, display: "flex", flexDirection: "column", justifyContent: "safe center", padding: `${S(6)} 0`, overflowY: "auto" }}>
                {t.plates != null ? (
                  <>
                    <div style={{ display: "flex", alignItems: "baseline", gap: S(8) }}>
                      <span style={{ fontSize: S(42), fontWeight: 800, letterSpacing: "-0.04em", lineHeight: 1, color: t.color }}>{displayPlates}</span>
                      <span style={{ fontSize: S(14.5), fontWeight: 700, color: C.body }}>{plateUnit} {t.extra ? "to sell tonight" : "expected tonight"}</span>
                    </div>
                    {t.extra ? (
                      <div style={{ display: "flex", alignItems: "center", gap: S(8), marginTop: S(7), flexWrap: "wrap" }}>
                        <span style={{ fontSize: S(12.5), fontWeight: 800, color: t.color, background: t.pill, border: "1px solid " + t.line, borderRadius: 999, padding: `${S(2)} ${S(10)}`, whiteSpace: "nowrap" }}>+{t.extra} over forecast</span>
                        <span style={{ fontSize: S(12.5), color: C.muted }}>Tonight’s forecast · {t.forecastLabel}</span>
                      </div>
                    ) : null}
                  </>
                ) : (
                  <>
                    {!t.risk && t.recipe.length > 0 && (
                      <p style={{ fontSize: S(14), fontWeight: 700, color: C.body }}>
                        In the recipe · {t.recipe[0].name}{t.recipe[0].qty && ` · ${t.recipe[0].qty}`}
                      </p>
                    )}
                    {t.supportingText && (
                      <p style={{ fontSize: S(14), color: C.body, lineHeight: 1.45, marginTop: S(4) }}>
                        {t.supportingText}
                      </p>
                    )}
                  </>
                )}
                {t.risk && (
                  <>
                    <div style={{ marginTop: S(8), display: "flex", justifyContent: "space-between", gap: S(8), fontSize: S(13.5) }}>
                      <span style={{ fontWeight: 700 }}>{t.risk.name}</span>
                      <span style={{ fontWeight: 700, color: t.risk.urgent ? "#cf6f62" : C.body, whiteSpace: "nowrap" }}>{t.risk.label}</span>
                    </div>
                    {t.risk.sub && <div style={{ fontSize: S(12.5), color: C.faint, marginTop: S(3) }}>{t.risk.sub}</div>}
                  </>
                )}
              </div>
              {foot("Recipe →")}
            </div>
          ) : (
            <div style={{ flex: 1, minHeight: 0, display: "flex", flexDirection: "column" }}>
              {t.price && <div style={{ fontSize: S(12.5), color: C.faint, marginTop: S(2) }}>{t.price} on the menu</div>}
              <Scroll style={{ margin: `${S(6)} 0 0` }}>
                <ul>
                  {t.recipe.map((g, k) => (
                    <li key={k} style={{ display: "flex", alignItems: "baseline", gap: S(8), padding: `${S(5)} 0`, fontSize: S(14) }}>
                      <span style={{ fontWeight: 600, color: g.risk ? "#cf6f62" : C.text }}>{g.name}</span>
                      <span style={{ flex: 1, borderBottom: "1px dotted #c9d0d1", transform: "translateY(-4px)" }} />
                      <span style={{ fontFamily: MONO, fontSize: S(12.5), color: g.risk ? "#cf6f62" : C.body }}>{g.qty}</span>
                    </li>
                  ))}
                </ul>
              </Scroll>
              {foot("← Back")}
            </div>
          )}
        </article>
      </div>
    </div>
  );
}

function LoadingCard({ label, height, style }) {
  return (
    <Card style={{ padding: 16, gap: 12, height, flex: height ? "0 1 auto" : 1, ...style }}>
      <h2 aria-busy="true" aria-label={`Loading ${label}`} style={{ fontSize: 16, fontWeight: 800 }}>{label}</h2>
      {[72, 48, 60].map((width) => (
        <span key={width} aria-hidden="true" style={{ width: `${width}%`, height: 9, flexShrink: 0, borderRadius: 5, background: "currentColor", opacity: 0.09 }} />
      ))}
    </Card>
  );
}

function Picks({ tickets, status, onRetry }) {
  const { phone, S } = useS();
  const [open, setOpen] = useState(-1);
  const pending = status === "loading";
  if (!pending && (status === "error" || !tickets.length)) {
    return (
      <Card tint style={{ alignItems: "center", justifyContent: "center", gap: S(10), padding: S(24), textAlign: "center", minHeight: phone ? 260 : 0, margin: phone ? "0 16px" : 0 }}>
        <div style={{ fontSize: S(16), fontWeight: 800 }}>{status === "error" ? "Tonight’s picks didn’t load." : "No picks for tonight yet."}</div>
        {status === "error" && onRetry && <button type="button" onClick={onRetry} style={{ height: S(40), padding: `0 ${S(18)}`, borderRadius: 999, border: 0, background: C.accent, color: "#fff", fontWeight: 700, cursor: "pointer" }}>Try again</button>}
      </Card>
    );
  }
  const list = pending
    ? ["Push tonight", "Recommend", "Mention"].map((label) => (
        <LoadingCard key={label} label={label} height={phone ? 300 : undefined} style={{ marginTop: S(10) }} />
      ))
    : tickets.map((t, i) => <Ticket key={i} t={t} flipped={open === i} onFlip={() => setOpen(open === i ? -1 : i)} />);
  return (
    <section aria-label="Tonight’s picks" style={{ display: "flex", flexDirection: "column", minHeight: 0, minWidth: 0 }}>
      <div aria-hidden="true" style={{ height: S(8), borderRadius: 6, background: "var(--rd-line-soft, #e7ecec)", margin: phone ? "0 16px" : 0, flex: "none" }} />
      {phone
        ? <div className={layout.carousel}>{list}</div>
        : <div style={{ display: "grid", gridTemplateColumns: `repeat(${list.length},minmax(0,1fr))`, gap: "var(--dash-gap)", flex: 1, minHeight: 0 }}>{list}</div>}
    </section>
  );
}

/* ── OptiScore and tag taps ──────────────────────────────────────── */

function OptiScore({ optiScore }) {
  const { phone, S } = useS();
  const segs = scoreBar(optiScore);
  const value = optiScore?.value;
  return (
    <Card tint={!phone} style={{ padding: phone ? "13px 14px" : `${S(10)} ${S(20)} ${S(12)}`, flex: "none" }}>
      <div style={{ display: "flex", alignItems: phone ? "center" : "flex-start", justifyContent: "space-between", gap: S(10) }}>
        <h2 style={{ fontSize: phone ? 13.5 : S(15), fontWeight: 800 }}>OptiScore</h2>
        {optiScore?.label && <span style={{ fontSize: phone ? 11 : S(12), fontWeight: 700, color: C.accentDeep, background: "var(--rd-tint, #e8f7f9)", borderRadius: 999, padding: phone ? "2px 8px" : `${S(3)} ${S(10)}`, whiteSpace: "nowrap" }}>{optiScore.label}</span>}
      </div>
      <div style={{ display: "flex", alignItems: "baseline", gap: S(5), marginTop: phone ? 6 : S(2) }}>
        <span style={{ fontSize: phone ? 28 : S(30), fontWeight: 800, letterSpacing: "-0.04em", lineHeight: 1 }}>{value ?? "—"}</span>
        <span style={{ fontSize: phone ? 12 : S(13.5), fontWeight: 700, color: phone ? "#a3adaf" : C.faint }}>/ 100</span>
      </div>
      <div style={{ display: value == null ? "none" : "flex", gap: 2, height: phone ? 7 : S(10), borderRadius: 5, overflow: "hidden", marginTop: S(9) }}>
        {segs.map((s, i) => <i key={i} title={s.name} style={{ flex: s.flex, background: s.color }} />)}
      </div>
    </Card>
  );
}

function TagTaps({ taps, tz }) {
  const { phone, S } = useS();
  const total = (taps || []).reduce((s, t) => s + t.today, 0);
  const today = <span style={{ display: "inline-flex", alignItems: "center", gap: S(6), fontSize: phone ? 11 : S(12.5), fontWeight: 700, color: "var(--rd-accent-deep, #2f8793)", whiteSpace: "nowrap" }}><i style={{ width: 7, height: 7, borderRadius: "50%", background: C.accent }} />{!phone && taps && taps.length ? `${total} today` : "Today"}</span>;
  if (phone) {
    return (
      <Card style={{ padding: "13px 14px" }}>
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}><h2 style={{ fontSize: 13.5, fontWeight: 800 }}>Tag taps</h2>{today}</div>
        <div style={{ display: "flex", alignItems: "baseline", gap: 4, marginTop: 6 }}><span style={{ fontSize: 28, fontWeight: 800, letterSpacing: "-0.04em", lineHeight: 1 }}>{taps ? total : "—"}</span><span style={{ fontSize: 12, fontWeight: 700, color: "#a3adaf" }}>taps</span></div>
        <div style={{ marginTop: 5 }}>
          {(taps || []).slice(0, 3).map((t) => (
            <div key={t.id} style={{ display: "flex", justifyContent: "space-between", alignItems: "center", fontSize: 12, padding: "2px 0" }}>
              <span style={{ color: C.muted, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>{t.label}</span>
              <b>{t.today}</b>
            </div>
          ))}
          {taps && !taps.length && <div style={{ fontSize: 12, color: C.faint }}>No tags set up yet</div>}
        </div>
      </Card>
    );
  }
  return (
    <Card tint style={{ flex: 1, padding: `${S(12)} ${S(20)}` }}>
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: S(8), marginBottom: S(2), flex: "none" }}><h2 style={{ fontSize: S(17), fontWeight: 800, letterSpacing: "-0.02em" }}>Tag taps</h2>{today}</div>
      {!taps && <div style={{ fontSize: S(13), color: C.faint, padding: `${S(8)} 0` }}>Couldn’t load taps.</div>}
      {taps && !taps.length && <div style={{ fontSize: S(13), color: C.faint, padding: `${S(8)} 0` }}>Your pass tags show up here once they’re set up.</div>}
      <Scroll>
        {(taps || []).map((t, i) => (
          <div key={t.id} style={{ display: "flex", alignItems: "center", gap: S(12), padding: `${S(4)} 0`, borderTop: i ? "1px solid #e1e7e8" : 0 }}>
            <div style={{ width: S(112), flex: "none", minWidth: 0 }}>
              <div style={{ fontSize: S(13.5), fontWeight: 700, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>{t.label}</div>
              <div style={{ fontSize: S(12), color: C.muted, whiteSpace: "nowrap" }}>{t.lastTapAt ? tapTime(t.lastTapAt, tz) : "—"}</div>
            </div>
            <div style={{ flex: 1, minWidth: 0, display: "flex", flexWrap: "wrap", gap: S(3) }}>
              {t.today
                ? Array.from({ length: Math.min(t.today, 20) }, (_, k) => <i key={k} style={{ width: S(9), height: S(9), borderRadius: "50%", background: "#5ab3bf" }} />)
                : <span style={{ fontSize: S(12), color: C.faint }}>No taps yet</span>}
            </div>
            <b style={{ minWidth: S(24), textAlign: "right", fontSize: S(14) }}>{t.today}</b>
          </div>
        ))}
      </Scroll>
    </Card>
  );
}

/* ── Recent updates ──────────────────────────────────────────────── */

function RecentUpdates({ updates }) {
  const { phone, S } = useS();
  const [on, setOn] = useState(0);
  const list = phone ? (updates?.list || []).slice(0, 5) : (updates?.list || []);
  const cur = list[Math.min(on, list.length - 1)];
  const rest = list.filter((x) => x !== cur);
  return (
    <Card tint style={{ padding: phone ? "16px 18px" : `${S(18)} ${S(20)}`, maxHeight: phone ? undefined : "100%", alignSelf: phone ? undefined : "start" }}>
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: S(10), marginBottom: S(10), flex: "none" }}>
        <h2 style={{ fontSize: S(17), fontWeight: 800, letterSpacing: "-0.02em" }}>Recent updates</h2>
        {updates?.unread > 0 && <span style={{ fontSize: S(12.5), fontWeight: 800, color: "#fff", background: C.accent, borderRadius: 999, padding: `${S(2)} ${S(9)}` }}>{updates.unread} new</span>}
      </div>
      {!list.length && <p style={{ fontSize: S(13.5), color: C.muted, lineHeight: 1.5 }}>{updates?.error ? "Couldn’t load recent updates." : "Nothing new. Price changes, invoices to review and dishes below target show up here."}</p>}
      <div data-updates-body style={{ minHeight: 0, overflowY: phone ? "visible" : "auto" }}>
        {cur && (
          <Link href={cur.href} style={{ background: "var(--rd-surface, #fff)", border: "1px solid var(--rd-line, #e1e7e8)", borderRadius: S(12), padding: `${S(12)} ${S(14)}`, display: "flex", flexDirection: "column", color: C.text, flex: "none" }}>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: S(8) }}>
              <span style={{ fontSize: S(11.5), fontWeight: 800, letterSpacing: "0.06em", textTransform: "uppercase", color: cur.color }}>{cur.label}</span>
              <span style={{ fontSize: S(11.5), color: C.faint }}>{cur.ago}</span>
            </div>
            <div style={{ fontSize: S(15), fontWeight: 800, lineHeight: 1.25, marginTop: S(6) }}>{cur.title}</div>
            <div style={{ fontSize: S(12.5), color: C.muted, marginTop: S(6), lineHeight: 1.5 }}>{cur.body}</div>
            <div style={{ paddingTop: S(4), fontSize: S(12.5), fontWeight: 700, color: C.accentDeep }}>{cur.link}</div>
          </Link>
        )}
        {rest.length > 0 && (
          <div style={{ marginTop: S(4) }}>
            {rest.map((x, i) => (
              <button key={x.id} type="button" onClick={event => {
                setOn(list.indexOf(x));
                if (!phone) event.currentTarget.closest("[data-updates-body]")?.scrollTo(0, 0);
              }} style={{ display: "flex", alignItems: "center", gap: S(10), width: "100%", padding: `${S(7)} 0`, border: 0, borderTop: i ? "1px solid #e6ebec" : 0, background: "none", font: "inherit", textAlign: "left", cursor: "pointer" }}>
                <span style={{ width: S(26), height: S(26), borderRadius: S(8), background: x.bg, color: x.color, display: "flex", alignItems: "center", justifyContent: "center", flex: "none", fontSize: S(12), fontWeight: 800 }}>{x.label[0]}</span>
                <span style={{ flex: 1, minWidth: 0, fontSize: S(13), fontWeight: 700, color: C.text, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>{x.title}</span>
                <span style={{ fontSize: S(11.5), color: C.faint, whiteSpace: "nowrap" }}>{x.ago}</span>
              </button>
            ))}
          </div>
        )}
      </div>
      <Link href="/client/notifications" style={{ flex: "none", marginTop: "auto", paddingTop: S(8), fontSize: S(14), fontWeight: 700 }}>All updates →</Link>
    </Card>
  );
}

/* ── What the picks earned ───────────────────────────────────────── */

function readSeen(prefix) {
  const dates = new Set();
  if (!prefix) return dates;
  try {
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i);
      if (key?.startsWith(prefix)) dates.add(key.slice(prefix.length));
    }
  } catch {}
  return dates;
}

function useValueCard(value, today, restaurantId, userId) {
  const [page, setPage] = useState(0);
  const [sel, setSel] = useState(null);
  const prefix = restaurantId && userId ? `om_settlement_seen:${restaurantId}:${userId}:` : null;
  const [seen, setSeen] = useState(null);

  useEffect(() => {
    const refresh = () => setSeen(readSeen(prefix));
    const onStorage = (event) => {
      if (event.key === null || (prefix && event.key.startsWith(prefix))) refresh();
    };
    window.addEventListener("storage", onStorage);
    refresh();
    return () => window.removeEventListener("storage", onStorage);
  }, [prefix]);
  const nights = value?.nights || [];
  const cal = useMemo(() => (today ? buildCalendar(nights, today, page) : null), [nights, today, page]);
  const byDate = useMemo(() => new Map(nights.map((n) => [n.date, n])), [nights]);
  const fresh = useMemo(() => {
    if (!today || !seen) return [];
    return newlySettled(nights, today).filter(night => !seen.has(night.date));
  }, [nights, today, seen]);
  const selected = sel && cal?.cells.some((c) => c.date === sel && c.pickable) ? sel : cal ? defaultNight(cal.cells) : null;
  const ticket = selected ? nightTicket(byDate.get(selected), today) : null;
  const markSeen = (date) => {
    if (prefix) {
      try { localStorage.setItem(prefix + date, "1"); } catch {}
    }
    setSeen(previous => new Set(previous).add(date));
  };
  const canNext = page > 0;
  // Earlier weeks only while they hold tracked nights that were loaded.
  const firstDate = [value?.effectiveDate, value?.from].filter(Boolean).sort().at(-1);
  const canPrev = !!(cal && firstDate && cal.start > firstDate);
  return {
    active: !!(value?.active && cal), cal, ticket, selected, fresh,
    pick: (date) => {
      setSel(date);
      if (fresh.some(night => night.date === date)) markSeen(date);
    },
    view: () => {
      const settled = fresh[0];
      if (!settled || !cal) return;
      const daysFromPageEnd = (Date.parse(cal.end) - Date.parse(settled.date)) / 86400000;
      setPage(Math.max(0, page + Math.floor(daysFromPageEnd / 35)));
      setSel(settled.date);
      markSeen(settled.date);
    },
    dismiss: () => { if (fresh[0]) markSeen(fresh[0].date); },
    prev: () => canPrev && setPage(page + 1), next: () => canNext && setPage(page - 1), canPrev, canNext,
  };
}

// The desktop card and its night ticket sit in different grid cells but
// share one selection, so the state lives in a small context.
const ValueCtx = createContext(null);

const DOWS = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];

function CalendarGrid({ v, freshDates, rowH }) {
  const { S } = useS();
  return (
    <div className={layout.calendar} style={{ flex: rowH ? "none" : 1, minHeight: 0, display: "flex", flexDirection: "column" }}>
      <div style={{ display: "grid", gridTemplateColumns: "repeat(7,1fr)", flex: "none" }}>
        {DOWS.map((d, i) => <span key={d} style={{ fontSize: S(12), fontWeight: 700, color: C.faint, textAlign: "center", padding: `${S(2)} 0 ${S(4)}`, background: i >= 5 ? "#f8faf9" : "transparent", borderRadius: "8px 8px 0 0" }}>{d}</span>)}
      </div>
      <div style={{ flex: rowH ? "none" : 1, minHeight: 0, display: "grid", gridTemplateColumns: "repeat(7,1fr)", gridTemplateRows: rowH ? `repeat(5,${rowH}px)` : "repeat(5,minmax(0,1fr))" }}>
        {v.cal.cells.map((c) => {
          const on = c.date === v.selected;
          const isToday = c.kind === "today";
          const color = isToday ? "#fff" : c.kind === "future" ? C.ghost : c.color;
          return (
            <button key={c.date} type="button" onClick={c.pickable ? () => v.pick(c.date) : undefined} disabled={!c.pickable} aria-pressed={on} aria-label={c.date}
              style={{ font: "inherit", border: 0, borderTop: "1px solid " + C.lineSoft, background: on ? "#e6f5f7" : c.weekend ? "#f8faf9" : "transparent", borderRadius: on ? S(10) : 0, cursor: c.pickable ? "pointer" : "default", display: "flex", alignItems: "center", justifyContent: "center", gap: S(6), padding: 0, position: "relative", color: "inherit", minHeight: 0, overflow: "hidden" }}>
              <span style={{ fontSize: isToday ? S(13) : c.kind === "future" ? S(13.5) : S(15), fontWeight: isToday ? 800 : c.weight || 600, color, textDecoration: c.est ? `underline dotted 2px ${color}` : "none", textUnderlineOffset: 5, background: isToday ? "#24a0b0" : "transparent", borderRadius: 12, minWidth: isToday ? S(24) : 0, height: isToday ? S(24) : "auto", padding: isToday ? `0 ${S(6)}` : 0, display: "inline-flex", alignItems: "center", justifyContent: "center" }}>{c.label}</span>
              {isToday && !rowH && <span style={{ fontSize: S(11.5), fontWeight: 700, color: C.accentDeep }}>Tonight</span>}
              {freshDates.has(c.date) && <i aria-label="Just settled" style={{ position: "absolute", top: "8%", right: "calc(50% - 22px)", width: 14, height: 14, borderRadius: "50%", background: GREEN, color: "#fff", fontSize: 9, fontStyle: "normal", fontWeight: 800, lineHeight: "14px", textAlign: "center" }}>✓</i>}
            </button>
          );
        })}
      </div>
    </div>
  );
}

function Breakdown({ title, total, color, dotted, rows }) {
  const { S } = useS();
  return (
    <div style={{ minWidth: 0 }}>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "baseline", paddingBottom: S(4), borderBottom: "1px solid #dfe5e6" }}>
        <span style={{ fontSize: S(13), fontWeight: 800 }}>{title}</span>
        <span style={{ fontSize: S(15), fontWeight: 800, color, textDecoration: dotted ? "underline dotted 2px" : "none", textUnderlineOffset: 4, whiteSpace: "nowrap" }}>{total}</span>
      </div>
      {!rows.length && <div style={{ fontSize: S(13), color: C.faint, padding: `${S(6)} 0` }}>Nothing to break down.</div>}
      {rows.map((r, i) => (
        <div key={i} style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: S(10), padding: `${S(5)} 0`, borderBottom: "1px solid " + C.lineSoft }}>
          <span style={{ fontSize: S(13.5), fontWeight: r.strong ? 700 : 500, color: r.strong ? C.text : C.muted, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>
            {r.dot && <i style={{ display: "inline-block", width: 8, height: 8, borderRadius: "50%", background: r.dot, marginRight: S(8) }} />}{r.name}
          </span>
          <span style={{ fontSize: S(13.5), fontWeight: 700, color: r.mc, whiteSpace: "nowrap" }}>{r.money}</span>
        </div>
      ))}
    </div>
  );
}

function Chip({ est, text }) {
  const { S } = useS();
  return <span style={{ fontSize: S(11), fontWeight: 800, borderRadius: 999, padding: `${S(2)} ${S(8)}`, background: est ? AMBER_BG : GREEN_BG, color: est ? AMBER : "var(--rd-green-ink, #3f7a52)", whiteSpace: "nowrap" }}>{text}</span>;
}

function NightTicket({ t, brk, setBrk }) {
  const { phone, S } = useS();
  if (!t) return <div style={{ fontSize: S(13.5), color: C.muted }}>Pick a night to see what it earned.</div>;
  const head = (
    <div style={{ display: "flex", justifyContent: "space-between", alignItems: "baseline", gap: S(8) }}>
      <span style={{ fontFamily: MONO, fontSize: S(10.5), letterSpacing: "0.1em", textTransform: "uppercase", color: C.faint }}>{t.day}</span>
      <span style={{ fontSize: S(11.5), fontWeight: 600, color: C.faint }}>{t.rel}</span>
    </div>
  );
  if (t.waiting) {
    return (
      <div>
        {head}
        <div style={{ fontSize: S(20), fontWeight: 800, marginTop: S(10) }}>Not scored yet</div>
        <p style={{ fontSize: S(13), color: C.muted, marginTop: S(6), lineHeight: 1.5 }}>{t.waitingText}</p>
      </div>
    );
  }
  const split = (key, label, val, valc, dotted, sub) => {
    const inner = (
      <>
        <div style={{ display: "flex", justifyContent: "space-between", fontSize: S(12), fontWeight: 700, color: C.muted }}><span>{label}</span>{phone && <span style={{ color: C.accentDeep }}>{brk === key ? "▴" : "▾"}</span>}</div>
        <div style={{ fontSize: S(20), fontWeight: 800, color: valc, textDecoration: dotted ? "underline dotted 2px" : "none", textUnderlineOffset: 4 }}>{val}</div>
        <div style={{ fontSize: S(11), color: C.faint }}>{sub}</div>
      </>
    );
    if (!phone) return <div style={{ flex: 1, minWidth: 0, ...(key === "l" ? { borderLeft: "1px solid " + C.lineSoft, paddingLeft: S(12) } : {}) }}>{inner}</div>;
    const open = brk === key;
    return <button type="button" onClick={() => setBrk(open ? "" : key)} aria-expanded={open} style={{ flex: 1, textAlign: "left", font: "inherit", color: "inherit", border: "1px solid " + (open ? C.tintLine : C.line), background: open ? C.tint : "var(--rd-surface, #fff)", borderRadius: 10, padding: "7px 9px", cursor: "pointer", marginRight: key === "w" ? 6 : 0 }}>{inner}</button>;
  };
  return (
    <div style={{ display: "flex", flexDirection: "column" }}>
      {head}
      <div style={{ marginTop: S(8), display: "flex", alignItems: "baseline", gap: S(10), flexWrap: "wrap" }}>
        <span style={{ fontSize: phone ? 40 : S(36), fontWeight: 800, letterSpacing: "-0.04em", lineHeight: 1, color: t.totalc, textDecoration: t.est ? "underline dotted 2px" : "none", textUnderlineOffset: 7 }}>{t.total}</span>
        <Chip est={t.est} text={t.chip} />
      </div>
      <div style={{ fontSize: S(12.5), color: C.muted, marginTop: S(5) }}>earned by the picks that night</div>
      <div style={{ display: "flex", marginTop: S(10), borderTop: "1px solid " + C.lineSoft, paddingTop: S(8) }}>
        {split("w", "Waste recovered", t.waste, t.wastec, t.est, t.wSub)}
        {split("l", "Profit lift", t.lift, t.liftc, false, "final at close")}
      </div>
      <div style={{ marginTop: S(10), paddingTop: S(8), borderTop: "1px solid " + C.lineSoft }}>
        <div style={{ display: "flex", justifyContent: "space-between", fontSize: S(11.5), color: C.muted, marginBottom: S(5), gap: S(8) }}><span>{t.prog}</span><span style={{ whiteSpace: "nowrap" }}>{t.finalShort}</span></div>
        <div style={{ height: S(6), borderRadius: 3, background: C.lineSoft, overflow: "hidden" }}><i style={{ display: "block", height: "100%", width: t.progw + "%", background: t.est ? "#e0b04f" : GREEN, borderRadius: 3 }} /></div>
        {phone && t.estLine && <div style={{ fontSize: 11.5, color: C.faint, marginTop: 8, lineHeight: 1.45 }}>{t.estLine}</div>}
      </div>
    </div>
  );
}

function ValueEmpty({ value }) {
  const { S } = useS();
  if (value?.loading) return <p style={{ fontSize: S(13.5), color: C.faint, marginTop: S(10) }}>Loading…</p>;
  const msg = !value
    ? "Couldn’t load what the picks earned. It’ll try again next time you open the dashboard."
    : "OptiMenu starts tracking this the day after it’s turned on for your restaurant. Each night your picks run, this shows the extra profit they brought in and the waste they saved.";
  return <p style={{ fontSize: S(13.5), color: C.muted, lineHeight: 1.55, marginTop: S(10) }}>{msg}</p>;
}

function SettledChip({ v }) {
  const { S } = useS();
  if (!v.active || !v.fresh.length) return null;
  return <button type="button" onClick={v.view} style={{ font: "inherit", fontSize: S(11.5), fontWeight: 800, color: "#fff", background: GREEN, border: 0, borderRadius: 999, padding: `${S(3)} ${S(10)}`, cursor: "pointer", whiteSpace: "nowrap" }}>{v.fresh.length} night{v.fresh.length === 1 ? "" : "s"} settled · view</button>;
}

function Arrows({ v }) {
  const { S } = useS();
  const b = (on) => ({ width: S(30), height: S(30), border: "1px solid " + C.line, borderRadius: S(8), display: "flex", alignItems: "center", justifyContent: "center", color: on ? C.body : "#c9d0d1", background: "#fff", cursor: on ? "pointer" : "default", padding: 0, fontSize: S(16) });
  return (
    <div style={{ display: "flex", alignItems: "center", gap: S(8) }}>
      <button type="button" aria-label="Earlier weeks" onClick={v.prev} disabled={!v.canPrev} style={b(v.canPrev)}>‹</button>
      <span style={{ fontSize: S(14), fontWeight: 700, whiteSpace: "nowrap" }}>{v.cal.range}</span>
      <button type="button" aria-label="Later weeks" onClick={v.next} disabled={!v.canNext} style={b(v.canNext)}>›</button>
    </div>
  );
}

// Desktop: the calendar card. It fills its grid cell; the calendar rows
// take whatever height is left after the header and the breakdown.
function PicksEarnedCard({ value }) {
  const { S } = useS();
  const v = useContext(ValueCtx);
  const freshDates = new Set(v.fresh.map((a) => a.date));
  return (
    <Card style={{ padding: `${S(18)} ${S(22)}`, height: v.active || value?.loading ? "100%" : "auto", alignSelf: "start" }}>
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", flexWrap: "wrap", gap: S(6), flex: "none" }}>
        <div style={{ display: "flex", alignItems: "baseline", flexWrap: "wrap", gap: S(8), minWidth: 0 }}>
          <h2 style={{ fontSize: S(17), fontWeight: 800, letterSpacing: "-0.02em", whiteSpace: "nowrap" }}>What the picks earned</h2>
          <SettledChip v={v} />
        </div>
        {v.active && <Arrows v={v} />}
      </div>
      {!v.active ? <ValueEmpty value={value} /> : (
        <>
          <div style={{ height: S(10), flex: "none" }} />
          <CalendarGrid v={v} freshDates={freshDates} />
          {v.ticket && (
            <div className={layout.breakdown}>
              <div style={{ display: "flex", alignItems: "baseline", justifyContent: "space-between", gap: S(10), margin: `${S(8)} 0 ${S(4)}`, paddingTop: S(7), borderTop: "1px solid #dfe5e6" }}>
                <div style={{ display: "flex", alignItems: "baseline", gap: S(8) }}><span style={{ fontSize: S(14.5), fontWeight: 800 }}>{v.ticket.day}</span><span style={{ fontSize: S(12), fontWeight: 700, color: C.faint }}>{v.ticket.rel}</span></div>
                <span style={{ fontSize: S(12), color: C.faint, whiteSpace: "nowrap" }}><span style={{ textDecoration: "underline dotted 2px " + C.faint, textUnderlineOffset: 4, fontWeight: 700 }}>dotted</span> = estimate, still settling</span>
              </div>
              {v.ticket.waiting ? <p style={{ fontSize: S(13), color: C.muted }}>{v.ticket.waitingText}</p> : (
                <div style={{ display: "grid", gridTemplateColumns: "minmax(0,1fr) minmax(0,1fr)", columnGap: S(32) }}>
                  <Breakdown title="Waste recovered" total={v.ticket.waste} color={v.ticket.wastec} dotted={v.ticket.est} rows={v.ticket.wasteRows} />
                  <Breakdown title="Profit lift" total={v.ticket.lift} color={v.ticket.liftc} rows={v.ticket.liftRows} />
                </div>
              )}
            </div>
          )}
        </>
      )}
    </Card>
  );
}

// Desktop: the night ticket beside the calendar card.
function PicksEarnedTicket() {
  const { S } = useS();
  const v = useContext(ValueCtx);
  if (!v.active) return null;
  return (
    <Card style={{ flex: "none", maxHeight: "60%", overflowY: "auto", padding: `${S(14)} ${S(20)}` }}>
      <NightTicket t={v.ticket} />
    </Card>
  );
}

function PicksEarnedPhone({ value }) {
  const v = useContext(ValueCtx);
  const [brk, setBrk] = useState("");
  const [month, setMonth] = useState(false);
  const freshDates = new Set(v.fresh.map((a) => a.date));
  const cells = v.active ? v.cal.cells : [];
  const index = cells.findIndex(cell => cell.date === v.selected);
  const start = index < 0 ? Math.max(0, cells.length - 7) : index - index % 7;
  const week = cells.slice(start, start + 7);
  const range = month || !week.length ? v.cal?.range : `Week of ${shortDay(week[0].date)}`;
  const banner = v.fresh[0];
  return (
    <Card style={{ padding: "16px 16px 18px", overflow: "visible" }}>
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 10 }}>
        <div><h2 style={{ fontSize: 17, fontWeight: 800, letterSpacing: "-0.02em" }}>What the picks earned</h2>{v.active && <div style={{ fontSize: 12, fontWeight: 600, color: C.faint, marginTop: 2 }}>{range}</div>}</div>
        {v.active && month && <div style={{ display: "flex", gap: 6 }}>
          <button type="button" aria-label="Earlier weeks" onClick={v.prev} disabled={!v.canPrev} style={{ width: 32, height: 32, border: "1px solid #e3e9ea", borderRadius: 8, background: "#fff", color: v.canPrev ? C.body : "#c9d0d1" }}>‹</button>
          <button type="button" aria-label="Later weeks" onClick={v.next} disabled={!v.canNext} style={{ width: 32, height: 32, border: "1px solid #e3e9ea", borderRadius: 8, background: "#fff", color: v.canNext ? C.body : "#c9d0d1" }}>›</button>
        </div>}
      </div>
      {!v.active ? <ValueEmpty value={value} /> : (
        <>
          {banner && (
            <div style={{ display: "flex", alignItems: "center", gap: 10, marginTop: 12, background: GREEN_BG, borderRadius: 10, padding: "8px 12px" }}>
              <span style={{ width: 20, height: 20, borderRadius: "50%", background: GREEN, color: "#fff", fontSize: 11, fontWeight: 800, display: "flex", alignItems: "center", justifyContent: "center", flex: "none" }}>✓</span>
              <span style={{ fontSize: 13, flex: 1 }}><b>{banner.day} just settled at {banner.final}.</b>{banner.was && banner.was !== banner.final && <span style={{ color: C.muted }}> It was estimated at {banner.was}.</span>}</span>
              <button type="button" onClick={v.view} style={{ font: "inherit", fontSize: 12.5, fontWeight: 800, color: "var(--rd-green-ink, #3f7a52)", background: "none", border: 0, cursor: "pointer", padding: 0 }}>View</button>
              <button type="button" onClick={v.dismiss} aria-label="Dismiss" style={{ font: "inherit", fontSize: 15, color: C.faint, background: "none", border: 0, cursor: "pointer", padding: "0 2px" }}>×</button>
            </div>
          )}
          <div style={{ height: 10 }} />
          {month ? <CalendarGrid v={v} rowH={44} freshDates={freshDates} /> : (
            <div className={layout.week} style={{ display: "grid", gridTemplateColumns: "repeat(7,1fr)", gap: 4 }}>
              {week.map((c, k) => {
                const on = c.date === v.selected;
                const isToday = c.kind === "today";
                return (
                  <button key={c.date} type="button" disabled={!c.pickable} onClick={c.pickable ? () => v.pick(c.date) : undefined} aria-current={isToday ? "date" : undefined} aria-pressed={on}
                    style={{ font: "inherit", border: "1px solid " + (on ? C.accent : C.line), background: on ? "#e6f5f7" : isToday ? "#e8f7f9" : "#fff", borderRadius: 10, padding: "6px 0", display: "flex", flexDirection: "column", alignItems: "center", gap: 2, cursor: c.pickable ? "pointer" : "default", position: "relative" }}>
                    <span style={{ fontSize: 10.5, fontWeight: 700, color: C.faint }}>{DOWS[k]}</span>
                    <span style={{ fontSize: 14, fontWeight: isToday ? 800 : c.weight || 600, color: isToday ? C.accentDeep : c.kind === "future" ? C.ghost : c.color, textDecoration: c.est ? "underline dotted 2px" : "none", textUnderlineOffset: 4 }}>{String(c.label).replace(/^[A-Z][a-z]+ /, "")}</span>
                    {freshDates.has(c.date) && <i style={{ position: "absolute", top: -5, right: -3, width: 14, height: 14, borderRadius: "50%", background: GREEN, color: "#fff", fontSize: 9, fontStyle: "normal", fontWeight: 800, lineHeight: "14px", textAlign: "center" }}>✓</i>}
                  </button>
                );
              })}
            </div>
          )}
          <div style={{ marginTop: 8, display: "flex", justifyContent: "space-between", alignItems: "center" }}>
            <button type="button" onClick={() => setMonth(!month)} style={{ border: 0, background: "none", padding: 0, font: "inherit", fontSize: 12.5, fontWeight: 700, color: C.accentDeep, cursor: "pointer" }}>{month ? "Show the week" : "Show the month"}</button>
            <span style={{ fontSize: 12, color: C.faint }}><span style={{ textDecoration: "underline dotted 2px " + C.faint, textUnderlineOffset: 4, fontWeight: 700 }}>dotted</span> = estimate, still settling</span>
          </div>
          <div style={{ marginTop: 10, padding: "12px 12px 14px", borderRadius: 12, background: C.panel, border: "1px solid #e6ecec" }}>
            <NightTicket t={v.ticket} brk={brk} setBrk={setBrk} />
          </div>
          {v.ticket && !v.ticket.waiting && brk && (
            <div style={{ marginTop: 12 }}>
              {brk === "w"
                ? <Breakdown title="Waste recovered" total={v.ticket.waste} color={v.ticket.wastec} dotted={v.ticket.est} rows={v.ticket.wasteRows} />
                : <Breakdown title="Profit lift" total={v.ticket.lift} color={v.ticket.liftc} rows={v.ticket.liftRows} />}
            </div>
          )}
        </>
      )}
    </Card>
  );
}

/* ── Running out of time ─────────────────────────────────────────── */

function RunningOut({ out }) {
  const { phone, S } = useS();
  return (
    <Card tint style={{ padding: phone ? "16px 18px" : `${S(14)} ${S(20)}`, flex: phone ? "none" : "0 1 auto" }}>
      <div style={{ display: "flex", alignItems: "baseline", justifyContent: "space-between", gap: S(10), marginBottom: S(4), flex: "none" }}>
        <h2 style={{ fontSize: S(17), fontWeight: 800, letterSpacing: "-0.02em" }}>Running out of time</h2>
        {!phone && <Link href="/client/ingredients" style={{ fontSize: S(13), fontWeight: 700, whiteSpace: "nowrap" }}>All ingredients →</Link>}
      </div>
      {!out.rows.length ? (
        <p style={{ fontSize: S(13.5), color: C.muted, lineHeight: 1.5 }}>Nothing is close to its use-by date in the next 3 days.</p>
      ) : (
        <div style={{ minHeight: 0, overflowY: "auto" }}>
          <div style={{ display: "flex", alignItems: "baseline", gap: S(8), marginBottom: S(4), flex: "none" }}><span style={{ fontSize: S(22), fontWeight: 800, letterSpacing: "-0.03em" }}>{out.totalText}</span><span style={{ fontSize: S(13), color: C.body }}>at risk in the next 3 days</span></div>
          {!out.partial && out.total > 0 && (
            <div style={{ display: "flex", gap: 3, height: phone ? 26 : S(20), borderRadius: S(7), overflow: "hidden", margin: `${S(2)} 0 ${S(6)}`, flex: "none" }}>
              {out.rows.filter(r => r.value > 0).map(r => (
                <div key={r.name} style={{ flex: r.value, background: r.bar, display: "flex", alignItems: "center", justifyContent: "center", fontSize: S(11), fontWeight: 800, color: "#fff", overflow: "hidden" }}>
                  {r.value / out.total > 0.12 ? r.money : ""}
                </div>
              ))}
            </div>
          )}
          <Scroll>
            {out.rows.map((r, i) => (
              <div key={i} style={{ display: "flex", alignItems: "center", gap: S(9), padding: `${S(4)} 0`, borderTop: i ? "1px solid #e1e7e8" : 0 }}>
                <i style={{ width: S(10), height: S(10), borderRadius: 3, background: r.bar, flex: "none" }} />
                <span style={{ flex: 1, fontSize: S(13.5), fontWeight: 700, minWidth: 0, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>{r.name}</span>
                <span style={{ fontSize: S(12), fontWeight: 700, color: r.text, whiteSpace: "nowrap" }}>{r.when}</span>
                <b style={{ fontSize: S(13.5), minWidth: S(48), textAlign: "right" }}>{r.money}</b>
              </div>
            ))}
          </Scroll>
        </div>
      )}
      {phone && <Link href="/client/ingredients" style={{ marginTop: "auto", paddingTop: 8, fontSize: 14, fontWeight: 700 }}>All ingredients →</Link>}
    </Card>
  );
}

/* ── Page ────────────────────────────────────────────────────────── */

export default function RdDashboard({
  account, loading, error, onRetry, dateLabel, greeting, today, tz,
  tickets, ticketsStatus, onRetryTickets, optiScore, taps, updates, runningOut, value, onSearch,
}) {
  const phone = useIsPhone();
  const user = rdUser(account);
  const titleKicker = [dateLabel, user.restaurant].filter(Boolean).join(" · ");
  const hello = `${greeting || "Welcome"}${user.first ? ", " + user.first : ""}.`;
  const set = ticketsStatus === "ready" && tickets.length ? "Tonight’s pass is set." : "";
  const servers = serversViewHref(account);
  const S = u;
  const v = useValueCard(value, today, account?.profile?.restaurant_id, account?.user?.id);

  const picks = <Picks tickets={tickets} status={loading ? "loading" : ticketsStatus} onRetry={onRetryTickets} />;
  const score = loading
    ? <LoadingCard label="OptiScore" height={phone ? 130 : 100} />
    : <OptiScore optiScore={optiScore} />;
  const tagTaps = loading || taps === undefined
    ? <LoadingCard label="Tag taps" height={phone ? 130 : undefined} />
    : <TagTaps taps={taps} tz={tz} />;
  const risk = loading
    ? <LoadingCard label="Running out of time" height={phone ? 140 : undefined} />
    : <RunningOut out={runningOut} />;
  const earningsPending = loading || value?.loading;
  const earnings = earningsPending
    ? <LoadingCard label="What the picks earned" height={phone ? 270 : undefined} />
    : phone ? <PicksEarnedPhone value={value} /> : <PicksEarnedCard value={value} />;
  const night = earningsPending
    ? <LoadingCard label="Selected night" height={165} style={{ maxHeight: "60%" }} />
    : <PicksEarnedTicket />;
  const recent = loading || updates?.loading
    ? <LoadingCard label="Recent updates" height={phone ? 180 : undefined} />
    : <RecentUpdates updates={updates} />;

  let body;
  if (error && !loading) body = <RdError message="The dashboard didn’t load." onRetry={onRetry} />;
  else if (phone) {
    body = (
      <>
        <div style={{ padding: "14px 16px 0", display: "flex", justifyContent: "space-between", alignItems: "flex-end", gap: 10 }}>
          <div><div style={{ fontFamily: MONO, fontSize: 10.5, letterSpacing: "0.12em", textTransform: "uppercase", color: C.faint }}>{titleKicker}</div>
            <h1 style={{ fontSize: 22, fontWeight: 800, letterSpacing: "-0.03em", marginTop: 4 }}>{hello}</h1></div>
          {servers && <a href={servers} target="_blank" rel="noopener noreferrer" style={{ fontSize: 12.5, fontWeight: 700, whiteSpace: "nowrap", paddingBottom: 3 }}>Servers’ view →</a>}
        </div>
        <div style={{ padding: "12px 0 0" }}>
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "baseline", padding: "0 16px 10px" }}>
            <h2 style={{ fontSize: 17, fontWeight: 800, letterSpacing: "-0.02em" }}>Tonight’s picks</h2>
            {tickets.length > 1 && <span style={{ fontSize: 12, fontWeight: 600, color: C.faint }}>swipe for all {tickets.length} →</span>}
          </div>
          {picks}
        </div>
        <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 10, padding: "0 16px 12px" }}>
          {score}
          {tagTaps}
        </div>
        <div style={{ display: "flex", flexDirection: "column", gap: 12, padding: "0 16px 28px" }}>
          {risk}
          {earnings}
          {recent}
        </div>
      </>
    );
  } else {
    // Two rows share the height under the title: tonight's tickets on top,
    // the month and what's running out below. Nothing here scrolls the page.
    body = (
      <main className={layout.main}>
        <div style={{ flex: "none" }}>
          <div style={{ fontFamily: MONO, fontSize: u(12), fontWeight: 500, letterSpacing: "0.12em", textTransform: "uppercase", color: C.faint }}>{titleKicker}</div>
          <h1 style={{ marginTop: u(4), fontSize: u(26), fontWeight: 800, letterSpacing: "-0.03em", lineHeight: 1.1 }}>{hello} {set && <span style={{ color: C.faint }}>{set}</span>}</h1>
        </div>
        <div className={layout.grid} style={
          !earningsPending && !v.active
            ? { gridTemplateRows: "clamp(235px, 34%, 260px) minmax(0, 1fr)" }
            : undefined
        }>
          {picks}
          <div className={layout.rail}>
            {score}
            {tagTaps}
          </div>
          <div className={layout.history}>
            {recent}
            {earnings}
          </div>
          <div className={layout.rail}>
            {night}
            {risk}
          </div>
        </div>
      </main>
    );
  }

  return (
    <Ctx.Provider value={{ phone, S }}>
      <ValueCtx.Provider value={v}>
        <RdShell phone={phone} className={layout.frame}>
          {phone ? <RdPhoneHeader active="dashboard" account={account} onSearch={onSearch} /> : <RdHeader active="dashboard" account={account} onSearch={onSearch} />}
          {body}
        </RdShell>
      </ValueCtx.Provider>
    </Ctx.Provider>
  );
}