// lib/admin/dailyBrief.js
// The 10 PM email: each client's day, what happened, what broke, and how many
// people visited the website.
//
// Client numbers come from admin_daily_brief() in Supabase. Visitors come from
// Vercel Web Analytics and need VERCEL_ANALYTICS_TOKEN. If Vercel cannot be
// reached, the brief still sends and says so.

import { Resend } from 'resend';
import { adminDb as db, etDate, addDays } from './requireAdmin';

const SITE = 'https://www.opti-menu.com';
const TEAM_ID = 'team_d9DxBrWlGkIYQ8TSN9kuQLn4';
const FONT = "-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif";

// The public website. Client, admin and staff screens are not counted.
const PAGES = [
  '/', '/about', '/faq', '/for-operators', '/for-receiving', '/for-staff', '/getting-set-up',
  '/how-it-picks', '/pos-integrations', '/pricing', '/privacy', '/terms', '/client/signup',
];

const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const plural = (n, word, many = `${word}s`) => `${Number(n).toLocaleString('en-US')} ${Number(n) === 1 ? word : many}`;
const money = (n) => Number(n).toLocaleString('en-US', { style: 'currency', currency: 'USD' });
const et = (d, options) => new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', ...options }).format(new Date(d));

// Midnight Eastern at the start of a YYYY-MM-DD day.
function startOfDay(day) {
  const noon = new Date(`${day}T12:00:00Z`);
  const hoursBehind = 12 - Number(et(noon, { hour: 'numeric', hourCycle: 'h23' }));
  return new Date(`${day}T${String(hoursBehind).padStart(2, '0')}:00:00Z`);
}

async function vercel(path, params) {
  const query = new URLSearchParams({
    projectId: process.env.VERCEL_PROJECT_ID || '',
    teamId: TEAM_ID,
    filter: `requestPath in (${PAGES.map((p) => `'${p}'`).join(', ')})`,
    ...params,
  });
  const res = await fetch(`https://api.vercel.com/v1/query/web-analytics/visits/${path}?${query}`, {
    headers: { Authorization: `Bearer ${process.env.VERCEL_ANALYTICS_TOKEN}` },
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(body.error?.message || `Vercel returned ${res.status}`);
  return body.data;
}

async function getVisitors(day) {
  if (!process.env.VERCEL_ANALYTICS_TOKEN) return { error: 'VERCEL_ANALYTICS_TOKEN is not set in Vercel' };
  try {
    const start = startOfDay(day).toISOString();
    const now = new Date().toISOString();
    const today = { since: start, until: now };
    const before = {
      since: startOfDay(addDays(day, -1)).toISOString(),
      until: new Date(startOfDay(day).getTime() - 1).toISOString(),
    };
    const [count, yesterday, pages, sources] = await Promise.all([
      vercel('count', today),
      vercel('count', before),
      vercel('aggregate', { ...today, by: 'requestPath', limit: '5' }),
      vercel('aggregate', { ...today, by: 'referrerHostname', limit: '5' }),
    ]);
    const top = (rows, field) => (rows || [])
      .filter((r) => r[field] && r[field] !== 'Others')
      .map((r) => ({ name: r[field], n: r.visitors ?? r.pageviews ?? 0 }))
      .sort((a, b) => b.n - a.n);
    return {
      visitors: count.visitors, pageviews: count.pageviews, yesterday: yesterday.visitors,
      pages: top(pages, 'requestPath'), sources: top(sources, 'referrerHostname'),
    };
  } catch (err) {
    console.error('[daily-brief] visitors:', err.message);
    return { error: err.message };
  }
}

// One client as [label, value] rows. "warn" rows are shown in orange.
function clientRows(c, day) {
  const seen = c.last_seen ? etDate(new Date(c.last_seen)) : null;
  const rows = [];
  if (c.waiting_on_you) rows.push(['Waiting on you', plural(c.waiting_on_you, 'message'), 'warn']);
  if (c.status !== 'active') rows.push(['Billing', c.status === 'trialing' ? 'Has not paid' : String(c.status).replace('_', ' '), 'warn']);
  if (!c.onboarded) rows.push(['Onboarding', 'Not finished', 'warn']);
  rows.push(['Logged in', !seen ? 'Never' : seen === day ? 'Used OptiMenu today' : `Last seen ${et(c.last_seen, { month: 'short', day: 'numeric' })}`]);
  rows.push(["Tonight's picks", c.picks?.length ? c.picks.join(', ') : 'None sent', c.picks?.length || !c.onboarded ? null : 'warn']);
  if (c.has_tags) rows.push(['Tag taps', plural(c.taps, 'tap')]);
  rows.push(['Invoices', c.invoices ? `${plural(c.invoices, 'added', 'added')}${c.invoice_total ? `, ${money(c.invoice_total)}` : ''}` : c.invoices_ever ? 'None today' : 'None uploaded yet']);
  if (c.dishes && c.costed < c.dishes) rows.push(['Dish costs', `${c.costed} of ${c.dishes} dishes costed`]);
  rows.push(['POS', !c.pos ? 'Not connected' : c.sales != null ? `${money(c.sales)} in sales last night` : 'Connected, no sales last night']);
  return rows;
}

const heading = (text) => `<tr><td style="padding:26px 32px 8px;font:700 12px ${FONT};letter-spacing:1px;color:#03808f">${esc(text)}</td></tr>`;
const list = (items, color = '#273538') => `<tr><td style="padding:0 32px">${items.map((t) => `<div style="font:14px/1.6 ${FONT};color:${color};padding:3px 0">${esc(t)}</div>`).join('')}</td></tr>`;
const table = (rows) => `<table role="presentation" width="100%" cellpadding="0" cellspacing="0">${rows.map(([label, value, tone]) => `<tr><td width="120" style="padding:4px 12px 4px 0;font:13px/1.5 ${FONT};color:#687a7e;vertical-align:top">${esc(label)}</td><td style="padding:4px 0;font:${tone === 'warn' ? '700 ' : ''}14px/1.5 ${FONT};color:${tone === 'warn' ? '#b04a2c' : '#273538'}">${esc(value)}</td></tr>`).join('')}</table>`;

export function briefEmail(day, brief, visits) {
  const dateLabel = et(`${day}T17:00:00Z`, { weekday: 'long', month: 'long', day: 'numeric' });
  const active = brief.clients.filter((c) => c.last_seen && etDate(new Date(c.last_seen)) === day).length;
  const alerts = [...new Set(brief.alerts)].map((t) => {
    const n = brief.alerts.filter((x) => x === t).length;
    return n > 1 ? `${t} (${n} times)` : t;
  });

  const summary = [
    plural(brief.paying, 'paying client'),
    `${active} active today`,
    alerts.length ? plural(brief.alerts.length, 'problem') : 'no problems',
    visits.error ? null : plural(visits.visitors, 'website visitor'),
  ].filter(Boolean).join(' · ');

  const website = visits.error
    ? [['Visitors', `Not available: ${visits.error}`, 'warn']]
    : [
        ['Visitors', `${Number(visits.visitors).toLocaleString('en-US')} today, ${Number(visits.yesterday).toLocaleString('en-US')} yesterday`],
        ['Page views', Number(visits.pageviews).toLocaleString('en-US')],
        ...(visits.pages.length ? [['Top pages', visits.pages.map((p) => `${p.name === '/' ? 'Home' : p.name} (${p.n})`).join(', ')]] : []),
        ...(visits.sources.length ? [['Came from', visits.sources.map((p) => `${p.name} (${p.n})`).join(', ')]] : []),
      ];

  const clients = brief.clients.map((c) => ({ ...c, rows: clientRows(c, day) }));
  const happened = brief.happened.length ? brief.happened : ['Nothing new today.'];
  const problems = alerts.length ? alerts : ['None.'];
  const lines = (rows) => rows.map(([label, value]) => `${label}: ${value}`).join('\n');

  return {
    subject: `OptiMenu daily brief: ${dateLabel}`,
    text: [
      summary,
      `WHAT HAPPENED\n${happened.join('\n')}`,
      ...clients.map((c) => `${c.name.toUpperCase()}\n${lines(c.rows)}`),
      `PROBLEMS\n${problems.join('\n')}`,
      `WEBSITE\n${lines(website)}`,
      `AI cost today: ${money(brief.ai_cost)}`,
    ].join('\n\n'),
    html: `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head>
<body style="margin:0;padding:28px 12px;background:#edf1f2">
  <table role="presentation" align="center" width="100%" cellpadding="0" cellspacing="0" style="max-width:600px;margin:0 auto;background:#ffffff;border:1px solid #dce4e6">
    <tr><td style="background:#101819;padding:22px 32px;border-bottom:4px solid #02a4ba"><img src="${SITE}/landing/logo-knockout.png" alt="OptiMenu" height="28" style="display:block;height:28px;width:auto;border:0"></td></tr>
    <tr><td style="padding:28px 32px 0">
      <h1 style="font:700 22px/1.3 ${FONT};color:#172325;margin:0 0 6px">${esc(dateLabel)}</h1>
      <div style="font:14px/1.6 ${FONT};color:#4b585b">${esc(summary)}</div>
    </td></tr>
    ${heading('WHAT HAPPENED')}${list(happened)}
    ${heading('CLIENTS')}
    ${clients.map((c) => `<tr><td style="padding:0 32px 14px"><div style="border:1px solid #dce4e6;border-radius:8px;padding:14px 16px">
      <a href="${SITE}/admin/restaurants/${c.id}" style="display:block;font:700 16px ${FONT};color:#172325;text-decoration:none;margin-bottom:6px">${esc(c.name)}</a>${table(c.rows)}</div></td></tr>`).join('') || list(['No clients yet.'])}
    ${heading('PROBLEMS')}${list(problems, alerts.length ? '#b04a2c' : '#273538')}
    ${heading('WEBSITE')}<tr><td style="padding:0 32px">${table(website)}</td></tr>
    <tr><td style="padding:22px 32px 26px;font:12px ${FONT};color:#78888b">AI cost today: ${money(brief.ai_cost)}</td></tr>
  </table>
</body></html>`,
  };
}

export async function sendDailyBrief(day = etDate()) {
  const { ALERT_EMAIL_TO: to, ALERT_EMAIL_FROM: from, RESEND_API_KEY: apiKey } = process.env;
  if (!to || !from || !apiKey) throw new Error('Missing ALERT_EMAIL_TO, ALERT_EMAIL_FROM or RESEND_API_KEY');

  const [{ data, error }, visits] = await Promise.all([db.rpc('admin_daily_brief', { p_day: day }), getVisitors(day)]);
  if (error) throw new Error(error.message);

  const sent = await new Resend(apiKey).emails.send({ from, to, ...briefEmail(day, data, visits) });
  if (sent.error) throw new Error(sent.error.message || 'Email failed');
  return { day, clients: data.clients.length, visitors: visits.visitors ?? null };
}