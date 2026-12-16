// components/redesign/RdChrome.js
// The shared frame for the redesigned screens (Signed off (final) boards):
// colors and type, the desktop header with its nav, the phone header with
// its menu sheet, the bell, the account menu and the page title row.
// Light only, as drawn. Every redesigned screen renders inside RdShell.
//
// Desktop works like an app window: the page is exactly the window's
// height and never scrolls. Every size on desktop is written with u(n),
// n pixels at a 1440 x 900 window, scaled to the window (the smaller of
// its width and height decides), so pages and cards shrink and grow with
// it. Long lists scroll inside their own card. Phones scroll normally.
import { useEffect, useState } from "react";
import Head from "next/head";
import Link from "next/link";
import { useRouter } from "next/router";
import supabase from "../../lib/supabaseClient";
import { useClientNotifications } from "../client/NotificationBell";

export const C = {
  text: "var(--rd-text, #141a1b)",
  body: "var(--rd-body, #4a5557)",
  muted: "var(--rd-muted, #5d6769)",
  faint: "var(--rd-faint, #7c8789)",
  ghost: "#c2c9ca",
  line: "var(--rd-line, #e3e9ea)",
  lineSoft: "var(--rd-line-soft, #eef1f1)",
  cardLine: "var(--rd-card-line, #d3dbdd)",
  panel: "var(--rd-panel, #f6f9f9)",
  accent: "#02a4ba",
  accentDeep: "var(--rd-accent-deep, #03707d)",
  tint: "var(--rd-tint, #e6f5f7)",
  tintLine: "#9fd3db",
  green: "#3f7a52",
  greenBg: "#eaf3ec",
  amber: "#9a6b12",
  amberBg: "#fbf3e2",
  red: "var(--rd-red, #a94d41)",
  redBg: "#fbe9e6",
};
export const SANS = "'Manrope',system-ui,-apple-system,sans-serif";
export const MONO = "'IBM Plex Mono',ui-monospace,SFMono-Regular,Menlo,monospace";
export const card = {
  background: "#fff",
  border: "1px solid " + C.cardLine,
  borderRadius: 16,
  boxShadow: "0 1px 2px rgba(17,24,25,0.04),0 12px 32px rgba(17,24,25,0.09)",
};
// n design pixels at a 1440 x 900 window, scaled to the current window.
export const u = (n) => `calc(${n} * var(--u))`;
export const kicker = { fontFamily: MONO, fontSize: 11, letterSpacing: "0.12em", textTransform: "uppercase", color: C.faint };

export const RD_NAV = [
  { key: "dashboard", label: "Dashboard", href: "/client/dashboard" },
  { key: "invoices", label: "Invoices", href: "/client/invoices" },
  { key: "ingredients", label: "Ingredients", href: "/client/ingredients" },
  { key: "menu-items", label: "Menu items", href: "/client/menu-items" },
  { key: "analytics", label: "Analytics", href: "/client/analytics" },
];

// Pages reached from the account menu rather than the top nav.
const MORE = [
  { key: "recipes", label: "Recipes and prep", href: "/client/recipes" },
  { key: "inventory-count", label: "Inventory count", href: "/client/inventory-count" },
  { key: "notifications", label: "Notifications", href: "/client/notifications" },
  { key: "settings", label: "Settings", href: "/client/profile" },
  { key: "contact", label: "Contact us", href: "/client/profile?tab=support" },
];

const RD_CSS = `
.rd,.rd *{box-sizing:border-box}
.rd{--u:1px}
.rd-desk{--u:clamp(0.6px, min(calc(100vw / 1440), calc(100vh / 900)), 1.5px);height:100vh;height:100dvh;overflow:hidden}
.rd{font-family:${SANS};color:${C.text};-webkit-font-smoothing:antialiased;background:#fff}
.rd p,.rd h1,.rd h2,.rd h3,.rd ul{margin:0;padding:0}
.rd ul{list-style:none}
.rd a{color:${C.accentDeep};text-decoration:none}.rd a:hover{color:${C.accent}}
.rd button{font-family:inherit}
.rd button:focus-visible,.rd a:focus-visible{outline:2px solid ${C.accent};outline-offset:2px}
.rd-nav a{color:${C.body}}.rd-nav a:hover{color:${C.text}}
.rd-ib:hover{border-color:${C.accent} !important}
.rd-row:hover{background:${C.panel}}
.rd-noscroll{scrollbar-width:none}.rd-noscroll::-webkit-scrollbar{display:none}
@keyframes rd-sheet-up{from{transform:translateY(100%)}to{transform:translateY(0)}}
@keyframes rd-fade{from{opacity:0}to{opacity:1}}
@keyframes rd-spin{to{transform:rotate(360deg)}}
@media (prefers-reduced-motion: reduce) {
  .rd, .rd * {
    animation: none !important;
    transition: none !important;
  }
}
`;

// The desktop shell is pinned to the window; the phone shell grows and scrolls.
export function RdShell({ children, style, phone, className = "" }) {
  return (
    <div className={`${phone ? "rd" : "rd rd-desk"} ${className}`} style={{ minHeight: phone ? "100vh" : undefined, display: "flex", flexDirection: "column", position: "relative", ...style }}>
      <Head>
        <link rel="preconnect" href="https://fonts.googleapis.com" />
        <link href="https://fonts.googleapis.com/css2?family=Manrope:wght@400;500;600;700;800&family=IBM+Plex+Mono:wght@400;500;600&display=swap" rel="stylesheet" />
      </Head>
      <style>{RD_CSS}</style>
      {children}
    </div>
  );
}

export function rdUser(account) {
  const name = (account?.profile?.full_name || "").trim();
  const first = name.split(/\s+/)[0] || "";
  const parts = name.split(/\s+/).filter(Boolean);
  const initials = ((parts[0]?.[0] || "") + (parts.length > 1 ? parts[parts.length - 1][0] : "")).toUpperCase() || "?";
  return { first, name, initials, restaurant: account?.restaurant?.name || "" };
}

// The servers' page for this restaurant. Opened through /staff/<token>, which
// shows tonight's tickets without logging a tag tap.
export function serversViewHref(account) {
  const t = account?.restaurant?.nfc_token;
  return t ? "/staff/" + t : null;
}

export async function rdSignOut(router) {
  try { await supabase.auth.signOut(); } catch {}
  router.push("/client/login");
}

function Logo({ h = 26 }) {
  return <img src="/landing/logo.png" alt="OptiMenu" style={{ height: h, width: "auto", display: "block" }} />;
}

function SearchIcon({ size = 17 }) {
  return <svg style={{ width: size, height: size }} viewBox="0 0 24 24" fill="none" stroke={C.muted} strokeWidth="1.8" strokeLinecap="round" aria-hidden="true"><circle cx="11" cy="11" r="7" /><path d="M20 20l-3.6-3.6" /></svg>;
}

export function RdBell({ size = 38, phone = false }) {
  const { unread } = useClientNotifications(0);
  const icon = phone ? 17 : u(17);
  return (
    <Link href="/client/notifications" aria-label={unread ? `Notifications, ${unread} unread` : "Notifications"} className="rd-ib"
      style={{ width: size, height: size, border: "1px solid " + C.line, borderRadius: "50%", background: "#fff", display: "flex", alignItems: "center", justifyContent: "center", position: "relative", color: C.body, flex: "none" }}>
      {phone
        ? <svg style={{ width: icon, height: icon }} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M6 8a6 6 0 0 1 12 0c0 7 3 9 3 9H3s3-2 3-9" /><path d="M10.3 21a1.94 1.94 0 0 0 3.4 0" /></svg>
        : <svg style={{ width: icon, height: icon }} viewBox="0 0 24 24" fill="none" stroke={C.muted} strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M6 16V11a6 6 0 0 1 12 0v5l1.5 2h-15z" /><path d="M10 20.5a2 2 0 0 0 4 0" /></svg>}
      {unread > 0 && <span style={{ position: "absolute", top: "21%", right: "24%", width: 7, height: 7, borderRadius: "50%", background: C.accent, border: "1.5px solid #fff" }} />}
    </Link>
  );
}

function useCloseOnEscape(open, close) {
  useEffect(() => {
    if (!open) return undefined;
    const onKey = (e) => { if (e.key === "Escape") close(); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, close]);
}

function AccountMenu({ user, onClose, onSignOut }) {
  useCloseOnEscape(true, onClose);
  const row = { display: "flex", alignItems: "center", minHeight: 40, padding: "0 12px", borderRadius: 8, fontSize: 14, fontWeight: 600, color: C.text };
  return (
    <>
      <div onClick={onClose} style={{ position: "fixed", inset: 0, zIndex: 199 }} />
      <div role="menu" style={{ position: "absolute", top: "calc(100% + 10px)", right: 0, width: 260, zIndex: 200, ...card, borderRadius: 14, padding: 6 }}>
        <div style={{ padding: "10px 12px 12px", borderBottom: "1px solid " + C.lineSoft, marginBottom: 4 }}>
          <div style={{ fontSize: 15, fontWeight: 800 }}>{user.name || user.first}</div>
          {user.restaurant && <div style={{ fontSize: 13, color: C.muted, marginTop: 2 }}>{user.restaurant}</div>}
        </div>
        {MORE.map((m) => (
          <Link key={m.key} href={m.href} role="menuitem" className="rd-row" style={row} onClick={onClose}>{m.label}</Link>
        ))}
        <div style={{ height: 1, background: C.lineSoft, margin: "4px 0" }} />
        <button type="button" role="menuitem" className="rd-row" onClick={() => { onClose(); onSignOut(); }} style={{ ...row, width: "100%", border: 0, background: "none", cursor: "pointer", color: C.red, textAlign: "left" }}>Sign out</button>
      </div>
    </>
  );
}

export function RdHeader({ active, account, onSearch }) {
  const router = useRouter();
  const [menu, setMenu] = useState(false);
  const user = rdUser(account);
  const servers = serversViewHref(account);
  return (
    <header style={{ height: u(64), display: "flex", alignItems: "center", justifyContent: "space-between", padding: `0 var(--rd-header-gutter, ${u(40)})`, borderBottom: "1px solid " + C.line, background: "#fff", flex: "none" }}>
      <div style={{ display: "flex", alignItems: "center", gap: u(26) }}>
        <Link href="/client/dashboard" aria-label="OptiMenu dashboard"><Logo h={u(26)} /></Link>
        <nav className="rd-nav" aria-label="Main" style={{ display: "flex", alignItems: "center" }}>
          {RD_NAV.map((n) => {
            const on = n.key === active;
            return (
              <Link key={n.key} href={n.href} aria-current={on ? "page" : undefined}
                style={{ position: "relative", height: u(64), display: "flex", alignItems: "center", padding: `0 ${u(14)}`, fontSize: u(15), fontWeight: on ? 700 : 600, color: on ? C.text : undefined }}>
                {n.label}
                {on && <span style={{ position: "absolute", left: u(14), right: u(14), bottom: -1, height: 3, borderRadius: "3px 3px 0 0", background: C.accent }} />}
              </Link>
            );
          })}
        </nav>
      </div>
      <div style={{ display: "flex", alignItems: "center", gap: u(10) }}>
        {servers && (
          <a href={servers} target="_blank" rel="noopener noreferrer" style={{ height: u(38), display: "flex", alignItems: "center", gap: u(6), padding: `0 ${u(15)}`, border: "1px solid " + C.line, borderRadius: 999, fontSize: u(14), fontWeight: 700, color: C.accentDeep, whiteSpace: "nowrap", marginRight: u(4) }}>
            See what servers see <span aria-hidden="true">→</span>
          </a>
        )}
        <button type="button" className="rd-ib" aria-label="Search" onClick={onSearch} style={{ width: u(38), height: u(38), border: "1px solid " + C.line, borderRadius: "50%", background: "#fff", display: "flex", alignItems: "center", justifyContent: "center", cursor: "pointer", padding: 0 }}>
          <SearchIcon size={u(17)} />
        </button>
        <RdBell size={u(38)} />
        <span style={{ width: 1, height: u(26), background: C.line, margin: `0 ${u(6)}` }} />
        <div style={{ position: "relative" }}>
          <button type="button" aria-haspopup="menu" aria-expanded={menu} onClick={() => setMenu((v) => !v)} style={{ display: "flex", alignItems: "center", gap: u(9), border: 0, background: menu ? C.tint : "none", cursor: "pointer", padding: u(4), paddingRight: u(8), borderRadius: 999 }}>
            <span style={{ width: u(32), height: u(32), borderRadius: "50%", background: C.accent, color: "#fff", display: "flex", alignItems: "center", justifyContent: "center", fontSize: u(13), fontWeight: 700 }}>{user.initials}</span>
            <span style={{ fontSize: u(15), fontWeight: 700, color: C.text }}>{user.first}</span>
            <svg width="12" height="12" viewBox="0 0 12 12" fill="none" stroke={C.faint} strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M3 4.5l3 3 3-3" /></svg>
          </button>
          {menu && <AccountMenu user={user} onClose={() => setMenu(false)} onSignOut={() => rdSignOut(router)} />}
        </div>
      </div>
    </header>
  );
}

function PhoneMenu({ active, user, onClose, onSearch, onSignOut }) {
  useCloseOnEscape(true, onClose);
  useEffect(() => {
    const prev = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => { document.body.style.overflow = prev; };
  }, []);
  const row = (on) => ({ display: "flex", alignItems: "center", justifyContent: "space-between", minHeight: 50, padding: "0 6px", borderBottom: "1px solid " + C.lineSoft, fontSize: 16, fontWeight: on ? 800 : 600, color: on ? C.accentDeep : C.text });
  return (
    <>
      <div onClick={onClose} style={{ position: "fixed", inset: 0, zIndex: 300, background: "rgba(17,24,25,0.42)", animation: "rd-fade .2s ease both" }} />
      <div role="dialog" aria-modal="true" aria-label="Menu" style={{ position: "fixed", left: 0, right: 0, bottom: 0, zIndex: 301, maxHeight: "88vh", overflowY: "auto", background: "#fff", borderRadius: "22px 22px 0 0", padding: "8px 16px calc(22px + env(safe-area-inset-bottom, 0px))", boxShadow: "0 -18px 40px rgba(17,24,25,0.18)", animation: "rd-sheet-up .28s cubic-bezier(.25,.8,.35,1) both" }}>
        <div style={{ width: 40, height: 5, borderRadius: 3, background: C.line, margin: "0 auto 12px" }} />
        <div style={{ display: "flex", alignItems: "center", gap: 12, padding: "2px 6px 14px", borderBottom: "1px solid " + C.lineSoft }}>
          <span style={{ width: 44, height: 44, borderRadius: "50%", background: C.accent, color: "#fff", fontSize: 15, fontWeight: 800, display: "flex", alignItems: "center", justifyContent: "center", flex: "none" }}>{user.initials}</span>
          <span style={{ flex: 1, minWidth: 0 }}>
            <span style={{ display: "block", fontSize: 17, fontWeight: 800 }}>{user.name || user.first}</span>
            {user.restaurant && <span style={{ display: "block", fontSize: 13, color: C.muted }}>{user.restaurant}</span>}
          </span>
          <button type="button" aria-label="Close" onClick={onClose} style={{ width: 44, height: 44, border: 0, background: "none", borderRadius: "50%", cursor: "pointer", display: "flex", alignItems: "center", justifyContent: "center" }}>
            <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke={C.muted} strokeWidth="1.8" strokeLinecap="round" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18" /></svg>
          </button>
        </div>
        <button type="button" onClick={() => { onClose(); if (onSearch) onSearch(); }} style={{ ...row(false), width: "100%", border: 0, borderBottom: "1px solid " + C.lineSoft, background: "none", cursor: "pointer", textAlign: "left" }}>
          <span>Search</span><SearchIcon />
        </button>
        {RD_NAV.map((n) => (
          <Link key={n.key} href={n.href} onClick={onClose} aria-current={n.key === active ? "page" : undefined} style={row(n.key === active)}>{n.label}</Link>
        ))}
        <div style={{ height: 10 }} />
        {MORE.map((m) => (
          <Link key={m.key} href={m.href} onClick={onClose} style={{ ...row(m.key === active), fontSize: 15 }}>{m.label}</Link>
        ))}
        <button type="button" onClick={() => { onClose(); onSignOut(); }} style={{ ...row(false), width: "100%", border: 0, background: "none", cursor: "pointer", color: C.red, textAlign: "left", fontSize: 15 }}>Sign out</button>
      </div>
    </>
  );
}

export function RdPhoneHeader({ active, account, onSearch }) {
  const router = useRouter();
  const [menu, setMenu] = useState(false);
  const user = rdUser(account);
  const ib = { width: 38, height: 38, border: "1px solid " + C.line, borderRadius: "50%", background: "#fff", display: "flex", alignItems: "center", justifyContent: "center", padding: 0, color: C.body, cursor: "pointer" };
  return (
    <header style={{ position: "sticky", top: 0, zIndex: 50, minHeight: 60, display: "flex", alignItems: "center", justifyContent: "space-between", padding: "env(safe-area-inset-top, 0px) 16px 0", borderBottom: "1px solid " + C.line, background: "#fff", flex: "none" }}>
      <Link href="/client/dashboard" aria-label="OptiMenu dashboard"><Logo h={22} /></Link>
      <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
        <RdBell phone />
        <span style={{ width: 34, height: 34, borderRadius: "50%", background: C.accent, color: "#fff", fontSize: 12.5, fontWeight: 800, display: "flex", alignItems: "center", justifyContent: "center" }}>{user.initials}</span>
        <button type="button" aria-label="Menu" aria-expanded={menu} onClick={() => setMenu(true)} style={ib}>
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" aria-hidden="true"><path d="M4 7h16M4 12h16M4 17h16" /></svg>
        </button>
      </div>
      {menu && <PhoneMenu active={active} user={user} onClose={() => setMenu(false)} onSearch={onSearch} onSignOut={() => rdSignOut(router)} />}
    </header>
  );
}

// Mono kicker over a big title. On the dashboard the action is the
// servers' view link; other pages pass a button or nothing.
export function RdPageTitle({ kickerText, title, sub, action, phone }) {
  if (phone) {
    return (
      <div style={{ padding: "14px 16px 0", display: "flex", justifyContent: "space-between", alignItems: "flex-end", gap: 10 }}>
        <div style={{ minWidth: 0 }}>
          {kickerText && <div style={{ ...kicker, fontSize: 10.5 }}>{kickerText}</div>}
          <h1 style={{ fontSize: 22, fontWeight: 800, letterSpacing: "-0.03em", marginTop: 4 }}>{title}</h1>
          {sub && <p style={{ fontSize: 14, color: C.muted, marginTop: 4 }}>{sub}</p>}
        </div>
        {action}
      </div>
    );
  }
  return (
    <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-end", gap: u(20), flex: "none" }}>
      <div style={{ minWidth: 0 }}>
        {kickerText && <div style={{ ...kicker, fontSize: u(12) }}>{kickerText}</div>}
        <h1 style={{ fontSize: u(28), fontWeight: 800, letterSpacing: "-0.035em", marginTop: u(5), lineHeight: 1.1 }}>{title}</h1>
        {sub && <p style={{ fontSize: u(15), color: C.muted, marginTop: u(5) }}>{sub}</p>}
      </div>
      {action}
    </div>
  );
}

export function RdLoading({ label = "Loading…" }) {
  return (
    <div role="status" style={{ flex: 1, display: "flex", alignItems: "center", justifyContent: "center", gap: 10, padding: 60, color: C.muted, fontSize: 15 }}>
      <span style={{ width: 18, height: 18, borderRadius: "50%", border: "2px solid " + C.line, borderTopColor: C.accent, animation: "rd-spin .8s linear infinite" }} />
      {label}
    </div>
  );
}

export function RdError({ message = "Something went wrong loading this.", onRetry }) {
  return (
    <div role="alert" style={{ flex: 1, display: "flex", flexDirection: "column", alignItems: "center", justifyContent: "center", gap: 12, padding: 60, textAlign: "center" }}>
      <div style={{ fontSize: 17, fontWeight: 800 }}>{message}</div>
      {onRetry && <button type="button" onClick={onRetry} style={{ height: 42, padding: "0 20px", borderRadius: 999, border: 0, background: C.accent, color: "#fff", fontSize: 15, fontWeight: 700, cursor: "pointer" }}>Try again</button>}
    </div>
  );
}