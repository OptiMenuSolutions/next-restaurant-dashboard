// lib/admin/clientActivity.js
// Emails Nick when a client does something he should know about: signs up,
// pays, uploads a menu, sends a message and so on.
//
// admin_client_activity() in Supabase finds what is new. Each one is emailed,
// then recorded in admin_activity_sent. If an email fails it is not recorded,
// so the next run tries it again.
//
// To add another email: add the event to the SQL function and a line here.

import { Resend } from 'resend';
import { adminDb as db } from './requireAdmin';

const SITE = 'https://www.opti-menu.com';
const FONT = "-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif";

const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const count = (n, word) => `${n} ${word}${Number(n) === 1 ? '' : 's'}`;
const money = (n) => Number(n).toLocaleString('en-US', { style: 'currency', currency: 'USD' });

function billing(a) {
  const was = String(a.previous || '').split(':')[0];
  if (a.info.status === 'canceled') return { title: 'canceled their subscription', text: 'Their Stripe subscription is canceled.' };
  if (a.info.status !== 'active') return { title: 'has a failed payment', text: `Stripe marked the subscription ${a.info.status.replace('_', ' ')}.` };
  if (was === 'past_due' || was === 'unpaid') return { title: 'fixed their payment', text: 'The subscription is active again.' };
  return { title: 'is now a paying customer', text: 'Their subscription is active.' };
}

// title follows the restaurant (or person) name, in the subject and heading.
const EMAILS = {
  signup: () => ({ title: 'signed up', text: 'They created an account. You will get another email when they pay.' }),
  billing,
  menu: (a) => ({ title: 'added their menu', text: `${count(a.info.dishes, 'dish').replace('dishs', 'dishes')} on the menu.` }),
  'menu-help': () => ({ title: 'asked us to review their menu', text: 'They handed the menu review to our team.' }),
  onboarded: (a) => ({ title: 'finished onboarding', text: `They are ready for a tag kit.\nShip to: ${a.info.ship_to || 'no address on file'}` }),
  recipes: (a) => {
    const added = Number(a.value) - Number(a.previous || 0);
    return { title: `uploaded ${count(added, 'recipe file')}`, text: `They now have ${count(a.info.total, 'recipe file')} uploaded.` };
  },
  invoice: (a) => ({ title: 'added their first invoice', text: [a.info.supplier, a.info.amount != null ? money(a.info.amount) : null].filter(Boolean).join(', ') || 'No supplier or total was read.' }),
  'pos-connected': () => ({ title: 'connected their POS', text: 'Sales will start syncing.' }),
  'pos-disconnected': () => ({ title: 'lost their POS connection', text: 'Sales are no longer syncing.' }),
  taps: () => ({ title: 'tapped a tag for the first time', text: 'Their tags have arrived and staff are using them.' }),
  'scanner-invite': (a) => ({ title: 'invited an invoice scanner', text: `They invited ${a.info.name || 'someone'}. You will get another email when they join.` }),
  scanner: (a) => ({ title: 'has a new invoice scanner', text: `${a.info.name || 'Someone'} joined and can now scan invoices.` }),
  'scanner-expired': (a) => ({ title: 'has an unused scanner invite', text: `The invite for ${a.info.name || 'someone'} expired before they joined. The client can send a new code.` }),
  'scanner-removed': (a) => ({ title: 'removed an invoice scanner', text: `${a.info.name || 'Someone'} can no longer scan invoices.` }),
  'sales-file': (a) => ({ title: 'uploaded a sales file', text: `${count(a.info.rows, 'row')}, ${a.info.from} to ${a.info.to}.` }),
  address: (a) => ({ title: 'changed their shipping address', text: `Now: ${a.info.ship_to || 'blank'}` }),
  count: () => ({ title: 'submitted an inventory count', text: 'The count is saved on their account.' }),
  message: (a) => ({ title: 'sent you a message', text: `${a.info.subject ? `Subject: ${a.info.subject}\n\n` : ''}${a.info.body}`, link: '/admin/support', button: 'Open support' }),
  'stuck-pay': () => ({ title: 'signed up but has not paid', text: 'It has been over 24 hours since they created the account.' }),
  'stuck-setup': () => ({ title: 'has not finished onboarding', text: 'They have paid, but it has been over 24 hours since they signed up.' }),
  closed: () => ({ title: 'closed their account', text: 'Their data is kept for 60 days, then deleted.' }),
  reopened: () => ({ title: 'reopened their account', text: 'They signed back in and restored the account.' }),
  'pos-request': (a) => ({
    title: `asked about ${a.info.pos}`,
    text: `${a.info.name}, ${a.info.email}\n${count(a.info.locations, 'location')}${a.info.notes ? `\n\n${a.info.notes}` : ''}`,
    link: null,
  }),
};

export function activityEmail(a) {
  const make = EMAILS[a.kind];
  if (!make) return null;
  const { title, text, link = `/admin/restaurants/${a.restaurant_id}`, button = 'Open in admin' } = make(a);
  const who = a.restaurant || a.info.restaurant || a.person || a.email || 'A new account';
  const contact = [a.person, a.email].filter(Boolean).join(', ');
  const url = link ? `${SITE}${link}` : null;

  return {
    subject: `${who} ${title}`.replace(/\s+/g, ' ').slice(0, 200),
    text: [text, contact, url].filter(Boolean).join('\n\n'),
    html: `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head>
<body style="margin:0;padding:28px 12px;background:#edf1f2">
  <table role="presentation" align="center" width="100%" cellpadding="0" cellspacing="0" style="max-width:600px;margin:0 auto;background:#ffffff;border:1px solid #dce4e6">
    <tr><td style="background:#101819;padding:22px 32px;border-bottom:4px solid #02a4ba"><img src="${SITE}/landing/logo-knockout.png" alt="OptiMenu" height="28" style="display:block;height:28px;width:auto;border:0"></td></tr>
    <tr><td style="padding:30px 32px">
      <h1 style="font:700 22px/1.3 ${FONT};color:#172325;margin:0 0 14px">${esc(who)} ${esc(title)}</h1>
      <div style="font:15px/1.7 ${FONT};color:#273538;white-space:pre-line">${esc(text)}</div>
      ${contact ? `<div style="font:13px/1.6 ${FONT};color:#687a7e;margin-top:16px">${esc(contact)}</div>` : ''}
      ${url ? `<a href="${url}" style="display:inline-block;margin-top:22px;background:#101819;border-radius:8px;padding:13px 24px;font:600 14px ${FONT};color:#ffffff;text-decoration:none">${esc(button)}</a>` : ''}
    </td></tr>
  </table>
</body></html>`,
  };
}

export async function sendClientActivity() {
  const { ALERT_EMAIL_TO: to, ALERT_EMAIL_FROM: from, RESEND_API_KEY: apiKey } = process.env;
  if (!to || !from || !apiKey) throw new Error('Missing ALERT_EMAIL_TO, ALERT_EMAIL_FROM or RESEND_API_KEY');

  const { data, error } = await db.rpc('admin_client_activity');
  if (error) throw new Error(error.message);

  const order = Object.keys(EMAILS);
  const items = (data || []).sort((a, b) => order.indexOf(a.kind) - order.indexOf(b.kind));
  const resend = new Resend(apiKey);
  const hour = new Date().toISOString().slice(0, 13);
  const result = { sent: [], failed: [] };

  for (const a of items) {
    try {
      const email = activityEmail(a);
      if (!email) throw new Error(`No email written for ${a.kind}`);
      // The key stops a second copy if two runs overlap.
      // Test accounts are recorded but never emailed.
      const isTest = /^nlavin17\+/i.test(a.email || '');
      if (!isTest) {
        const sent = await resend.emails.send({ from, to, ...email }, { idempotencyKey: `${a.key}:${a.value}:${hour}`.slice(0, 256) });
        if (sent.error) throw new Error(sent.error.message || 'Email failed');
      }
      const saved = await db.from('admin_activity_sent').upsert({ key: a.key, value: a.value, title: isTest ? null : email.subject, sent_at: new Date().toISOString() });
      if (saved.error) throw new Error(saved.error.message);
      result.sent.push(a.key);
    } catch (err) {
      console.error(`[client-activity] ${a.key}:`, err.message);
      result.failed.push({ key: a.key, error: err.message });
    }
  }
  return result;
}