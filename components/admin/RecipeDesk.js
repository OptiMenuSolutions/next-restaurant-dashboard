// components/admin/RecipeDesk.js
// The admin Recipes & prep screen for one restaurant. The dish list is on the
// left. The right side shows where the menu stands, or the open recipe with
// its ingredients under each part of the plate. Clean enough to share on a
// call with the owner. Saving goes through /api/admin/recipe-setup.

import { useEffect, useMemo, useRef, useState } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/router';
import supabase from '../../lib/supabaseClient';
import useIsPhone from '../../lib/admin/useIsPhone';
import { useAdminFetch } from '../../lib/admin/useAdminFetch';
import { useLeaveGuard } from '../../lib/useLeaveGuard';
import { UNITS, normalizeUnit } from '../../lib/recipes/compile';
import { recipeRequest } from '../client/RecipeWorkspace';
import LeaveGuardModal from '../LeaveGuardModal';
import Picker from '../client/Picker';
import { Confirm, Dialog } from './AdminShell';

const CSS = `
.rx{flex:1;min-height:0;display:flex;flex-direction:column;gap:18px;color:var(--text)}
.rx-mono{font-family:'IBM Plex Mono',ui-monospace,monospace}
.rx-head{display:flex;align-items:flex-end;justify-content:space-between;gap:16px;flex-wrap:wrap}
.rx-back{font:600 11px 'IBM Plex Mono',monospace;letter-spacing:.12em;text-transform:uppercase}
.rx h1{margin-top:6px;font-size:28px;font-weight:800;letter-spacing:-.03em;line-height:1.1}
.rx h1 span{color:var(--faint)}
.rx-tools{display:flex;gap:10px;align-items:center}
.rx-search{height:40px;width:250px;border:1px solid var(--line);border-radius:12px;padding:0 13px;background:var(--shell);color:var(--text);font:500 13.5px 'Manrope',sans-serif}
.rx-search:focus{outline:2px solid var(--accent);outline-offset:-1px}
.rx-btn,.rx-pri{min-height:40px;padding:0 17px;border-radius:20px;border:1px solid var(--line);background:var(--shell);color:var(--text);font:700 13px 'Manrope',sans-serif;cursor:pointer;white-space:nowrap;display:inline-flex;align-items:center;justify-content:center;gap:7px}
.rx-btn:hover:not(:disabled){border-color:var(--accent)}
.rx-pri{border-color:transparent;background:var(--accent-deep);color:var(--on-accent)}
.rx-pri:hover:not(:disabled){filter:brightness(1.08)}
.rx-btn:disabled,.rx-pri:disabled{opacity:.45;cursor:default}
.rx-small{min-height:34px;padding:0 14px;font-size:12.5px}
.rx-round{width:40px;height:40px;padding:0;border-radius:50%;flex-shrink:0}
.rx-body{flex:1;min-height:0;display:grid;grid-template-columns:minmax(300px,.74fr) minmax(0,1fr);gap:22px}
.rx-card{border:1px solid var(--line);border-radius:18px;background:var(--shell);box-shadow:0 1px 2px rgba(17,24,25,.04),0 8px 22px rgba(17,24,25,.05);min-width:0;min-height:0;display:flex;flex-direction:column;overflow:hidden}
.rx-scroll{flex:1;min-height:0;overflow-y:auto;scrollbar-width:thin;scrollbar-color:var(--line) transparent}
.rx-tabs{display:flex;gap:2px;margin:16px 18px;padding:3px;border-radius:11px;background:var(--panel);flex-shrink:0}
.rx-tabs button{flex:1;min-height:36px;border:0;border-radius:9px;background:transparent;color:var(--muted);font:700 13px 'Manrope',sans-serif;cursor:pointer}
.rx-tabs button[aria-pressed=true]{background:var(--shell);color:var(--text);box-shadow:0 1px 3px rgba(17,24,25,.14)}
.rx-group{position:sticky;top:0;z-index:1;display:flex;justify-content:space-between;gap:10px;padding:10px 20px;background:color-mix(in srgb,var(--panel) 55%,var(--shell));border-top:1px solid var(--line-soft);border-bottom:1px solid var(--line-soft);font:600 10.5px 'IBM Plex Mono',monospace;letter-spacing:.12em;text-transform:uppercase;color:var(--muted)}
.rx-row{width:100%;display:flex;align-items:center;gap:14px;padding:11px 20px;border:0;border-bottom:1px solid var(--line-soft);background:transparent;color:var(--text);font:inherit;text-align:left;cursor:pointer}
.rx-row:hover{background:var(--panel)}
.rx-row{scroll-margin:44px 0 12px}
.rx-row[aria-current=true]{background:var(--accent-tint);box-shadow:inset 3px 0 0 var(--accent)}
.rx-row strong{display:block;font-size:14px;font-weight:700;letter-spacing:-.01em;line-height:1.35}
.rx-sub{display:block;margin-top:2px;font-size:12.5px;color:var(--muted);line-height:1.45}
.rx-end{margin-left:auto;flex-shrink:0;text-align:right;font-size:13px;font-weight:700}
.rx-pad{padding:22px 24px}
.rx h2{font-size:22px;font-weight:800;letter-spacing:-.025em;line-height:1.2}
.rx h3{font-size:16px;font-weight:800;letter-spacing:-.015em}
.rx-stats{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));margin-top:16px}
.rx-stats>div+div{border-left:1px solid var(--line-soft);padding-left:20px}
.rx-stats b{display:block;margin-top:2px;font-size:32px;font-weight:800;letter-spacing:-.035em;line-height:1.15}
.rx-sections{margin-top:16px;padding-top:8px;border-top:1px solid var(--line-soft)}
.rx-section{width:100%;display:grid;grid-template-columns:minmax(0,170px) minmax(0,1fr) 62px;gap:16px;align-items:center;padding:7px 8px;margin:0 -8px;width:calc(100% + 16px);border:0;border-radius:8px;background:none;color:var(--text);font:600 13px 'Manrope',sans-serif;text-align:left;cursor:pointer}
.rx-section:hover,.rx-section[aria-pressed=true]{background:var(--accent-tint)}
.rx-bar{height:7px;border-radius:4px;background:var(--line-soft);overflow:hidden;display:flex}
.rx-match{display:grid;grid-template-columns:minmax(0,1fr) minmax(0,1.25fr) auto;gap:12px;align-items:center;padding:9px 0;border-top:1px solid var(--line-soft)}
.rx-pill{display:inline-flex;align-items:center;min-height:24px;padding:0 10px;border-radius:12px;font-size:12px;font-weight:700;white-space:nowrap}
.rx-title{width:100%;border:1px solid var(--line);border-radius:10px;padding:5px 11px;background:var(--shell);color:var(--text);font:800 20px 'Manrope',sans-serif;letter-spacing:-.025em}
.rx-check{margin-top:16px;padding:12px 15px;border-radius:12px;background:var(--amber-tint);font-size:13px;line-height:1.5;display:flex;align-items:center;gap:14px}
.rx-check>span{flex:1;min-width:0}
.rx-part{margin-top:16px}
.rx-parthead{display:flex;align-items:center;gap:9px;padding-bottom:7px;border-bottom:2px solid var(--line-soft)}
.rx-parthead i{width:10px;height:10px;border-radius:3px;flex-shrink:0}
.rx-parthead input{flex:1;min-width:0;height:28px;margin-left:-6px;padding:0 6px;border:1px solid transparent;border-radius:7px;background:transparent;color:var(--text);font:800 14.5px 'Manrope',sans-serif}
.rx-parthead input:hover{border-color:var(--line)}
.rx-parthead input:focus{border-color:var(--accent);outline:0}
.rx-line{display:grid;grid-template-columns:minmax(0,1fr) 82px 96px 64px;gap:10px;align-items:center;padding:5px 0 5px 19px;border-bottom:1px solid var(--line-soft)}
.rx-name>div>button{border-color:transparent !important;background:transparent !important;padding:0 8px !important;margin-left:-8px;font-weight:600 !important}
.rx-name>div>button svg{opacity:0}
.rx-name>div>button:hover{border-color:var(--line) !important}
.rx-name>div>button:hover svg{opacity:1}
.rx-qty{width:100%;height:40px;padding:0 11px;border:1px solid var(--line);border-radius:10px;background:var(--shell);color:var(--text);font:500 14px 'IBM Plex Mono',monospace;text-align:right;-moz-appearance:textfield}
.rx-qty::-webkit-outer-spin-button,.rx-qty::-webkit-inner-spin-button{-webkit-appearance:none}
.rx-qty:focus{outline:2px solid var(--accent);outline-offset:-1px}
.rx-qty.rx-warn,.rx-warn>div>button{border-color:var(--amber) !important;background:var(--amber-tint) !important}
.rx-icons{display:flex;gap:2px;justify-content:flex-end}
.rx-icon{width:30px;height:30px;border:0;border-radius:8px;background:none;color:var(--faint);display:flex;align-items:center;justify-content:center;cursor:pointer}
.rx-icon:hover{background:var(--panel);color:var(--text)}
.rx-link{border:0;background:none;padding:0;color:var(--accent-deep);font:700 13px 'Manrope',sans-serif;cursor:pointer}
.rx-link:hover{text-decoration:underline}
.rx-notes{width:100%;min-height:76px;margin-top:8px;padding:10px 12px;border:1px solid var(--line);border-radius:10px;background:var(--shell);color:var(--text);font:500 13.5px/1.5 'Manrope',sans-serif;resize:vertical}
.rx-foot{flex-shrink:0;display:flex;align-items:center;gap:10px;padding:13px 24px;border-top:1px solid var(--line);background:var(--shell)}
.rx-foot>span{flex:1;min-width:0;font-size:12.5px;line-height:1.4;color:var(--muted)}
.rx-menu{position:absolute;right:0;top:calc(100% + 6px);z-index:60;width:276px;padding:6px;border:1px solid var(--line);border-radius:12px;background:var(--shell);box-shadow:var(--shadow-lg)}
.rx-menu button{width:100%;display:flex;justify-content:space-between;gap:10px;padding:9px 11px;border:0;border-radius:8px;background:none;color:var(--text);font:600 13px 'Manrope',sans-serif;text-align:left;cursor:pointer}
.rx-menu button:hover:not(:disabled){background:var(--panel)}
.rx-menu button:disabled{opacity:.45;cursor:default}
.rx-menu p{padding:9px 11px 5px;font:600 10px 'IBM Plex Mono',monospace;letter-spacing:.12em;text-transform:uppercase;color:var(--faint)}
.rx-toast{position:fixed;left:50%;top:14px;transform:translateX(-50%);z-index:250;max-width:min(560px,calc(100vw - 32px));display:flex;align-items:center;gap:14px;padding:12px 18px;border-radius:14px;background:var(--text);color:var(--shell);font-size:13.5px;font-weight:600;line-height:1.45;box-shadow:var(--shadow-lg)}
.rx-toast button{border:0;background:none;color:inherit;font:700 13px 'Manrope',sans-serif;text-decoration:underline;cursor:pointer;white-space:nowrap}
@media(max-width:720px){
  .rx-body{display:block}
  .rx-card{overflow:visible}
  .rx-tools{width:100%}
  .rx-search{flex:1;width:auto;min-width:0}
  .rx-pad{padding:16px}
  .rx-line{grid-template-columns:minmax(0,1fr) 92px 64px;padding-left:0}
  .rx-line .rx-name{grid-column:1 / -1}
  .rx-match{grid-template-columns:minmax(0,1fr) auto}
  .rx-match>:first-child{grid-column:1 / -1}
  .rx-section{grid-template-columns:minmax(0,1fr) 70px 58px;gap:10px}
  .rx-foot{position:sticky;bottom:calc(64px + env(safe-area-inset-bottom));padding:12px 16px;flex-wrap:wrap;border-radius:0 0 18px 18px}
  .rx-foot>span{flex:1 1 100%}
  .rx-foot button{flex:1}
  .rx-toast{top:58px;width:calc(100vw - 32px)}
  .rx-stats>div+div{padding-left:12px}
  .rx-stats>div>span:last-child{display:none}
  .rx-stats>div>span{font-size:12px !important}
}
`;

const clone = value => JSON.parse(JSON.stringify(value));
const blank = () => ({ yield_quantity: '', yield_unit: 'oz', lines: [] });
const cap = text => { const s = String(text || ''); return s.charAt(0).toUpperCase() + s.slice(1); };
const count = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const dollars = n => `$${Number(n).toLocaleString('en-US', { minimumFractionDigits: Number(n) % 1 ? 2 : 0, maximumFractionDigits: 2 })}`;
const MIME = {
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  xlsm: 'application/vnd.ms-excel.sheet.macroEnabled.12',
  csv: 'text/csv',
  txt: 'text/plain',
};
const PARTS = ['Protein', 'Side', 'Vegetable', 'Sauce', 'Garnish'];
const SHADES = ['var(--accent-deep)', 'var(--accent)', 'color-mix(in srgb, var(--accent) 60%, var(--shell))', 'color-mix(in srgb, var(--accent) 35%, var(--shell))'];
const METHODS = [['upload', 'Uploads their recipes'], ['assisted', 'Works with OptiMenu'], ['manual', 'Builds their own']];
const MATCHING = { locked: 'Starts after the first confirmed recipe', strict: 'On, confirmed recipes only', normal: 'On, full ingredient library' };

// Words the upload reader fills in when a sheet doesn't name a part.
const NOT_A_PART = new Set(['', 'recipe', 'ingredient', 'ingredients', 'batch', 'case', 'each']);

function partOf(line) {
  const part = String(line.component || '').trim();
  const key = part.toLowerCase();
  if (NOT_A_PART.has(key)) return '';
  if (!line.prep_id && key === String(line.name || '').trim().toLowerCase()) return '';
  return part;
}

function partsOf(lines) {
  const parts = new Map();
  lines.forEach((line, index) => {
    const name = partOf(line);
    const key = name.toLowerCase();
    if (!parts.has(key)) parts.set(key, { key, name, rows: [] });
    parts.get(key).rows.push([line, index]);
  });
  return [...parts.values()];
}

const goodAmount = line => Number(line.quantity) > 0;
const goodUnit = line => UNITS.includes(normalizeUnit(line.unit));

// "Portions / yield: 64" on a dish means the sheet is for a whole batch.
function batchPortions(node) {
  if (node.kind !== 'dish') return null;
  const notes = String(node.notes || '');
  const hit = notes.match(/portions?\s*\/?\s*yield\s*:?\s*(\d+)/i) || notes.match(/(\d+)\s*portions?\s*\/?\s*yield/i);
  return hit && Number(hit[1]) > 1 ? { text: hit[0], n: Number(hit[1]) } : null;
}

function checksOf(node) {
  const lines = node.draft?.lines || [];
  const amounts = lines.filter(l => !goodAmount(l)).length;
  const units = lines.filter(l => !goodUnit(l)).length;
  return [
    amounts && `${count(amounts, 'line needs', 'lines need')} an amount`,
    units && `${count(units, 'line needs', 'lines need')} a unit`,
  ].filter(Boolean);
}

// Which pile a dish or batch belongs in, and the words shown for it.
function standing(node) {
  if (node.no_recipe_required) return { pile: 'done', text: 'Sales only', color: 'var(--muted)', bg: 'var(--panel)' };
  const lines = node.draft?.lines?.length;
  if (node.published && node.status !== 'draft') return { pile: 'done', text: 'In use', color: 'var(--green)', bg: 'var(--green-tint)' };
  if (node.published) return { pile: 'review', text: 'Changes to confirm', color: 'var(--accent-deep)', bg: 'var(--accent-tint)' };
  if (!lines) return { pile: 'todo', text: 'No recipe', color: 'var(--amber)', bg: 'var(--amber-tint)' };
  if (node.status === 'skeleton') return { pile: 'todo', text: 'Needs amounts', color: 'var(--amber)', bg: 'var(--amber-tint)' };
  if (batchPortions(node) || checksOf(node).length) return { pile: 'review', text: 'Needs a check', color: 'var(--amber)', bg: 'var(--amber-tint)' };
  if (node.status === 'estimated') return { pile: 'review', text: 'Estimate', color: 'var(--accent-deep)', bg: 'var(--accent-tint)' };
  return { pile: 'review', text: node.source === 'upload' ? 'Ready to review' : 'Draft', color: 'var(--accent-deep)', bg: 'var(--accent-tint)' };
}

// Pairs uploaded recipes with dishes that have none, by the words they share.
// Rare words count for more. Each dish is only suggested once.
function words(name) {
  return String(name || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase()
    .replace(/1\/2/g, ' half ').replace(/(\d)\s*oz\b/g, '$1 oz').split(/[^a-z0-9]+/)
    .filter(w => w && !['with', 'and', 'the', 'for', 'of', 'in'].includes(w))
    .map(w => (w.length > 3 && w.endsWith('s') && !w.endsWith('ss') ? w.slice(0, -1) : w));
}

function pairUp(items, dishes) {
  const bags = dishes.map(d => new Set(words(d.name)));
  const weight = w => Math.log(1 + dishes.length / (0.5 + bags.filter(b => b.has(w)).length));
  const sum = list => list.reduce((total, w) => total + weight(w), 0);
  const scores = [];

  items.forEach(item => {
    const mine = [...new Set(words(item.name))];
    dishes.forEach((dish, i) => {
      const shared = mine.filter(w => bags[i].has(w));
      const score = shared.length ? (2 * sum(shared)) / (sum(mine) + sum([...bags[i]])) : 0;
      if (score > 0.34) scores.push([score, item.id, dish.id]);
    });
  });

  const pairs = {};
  const taken = new Set();
  scores.sort((a, b) => b[0] - a[0]).forEach(([, item, dish]) => {
    if (pairs[item] || taken.has(dish)) return;
    pairs[item] = dish;
    taken.add(dish);
  });
  return pairs;
}

// Keep the address in step with the open recipe without reloading the page.
function setAddress(id) {
  const url = new URL(window.location.href);
  if (id) url.searchParams.set('recipe', id);
  else url.searchParams.delete('recipe');
  window.history.replaceState(window.history.state, '', url);
}

function Svg({ d, size = 16 }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d={d} />
    </svg>
  );
}

const D = {
  upload: 'M12 16V4M7 9l5-5 5 5M4 16v4h16v-4',
  dots: 'M5 12h.01M12 12h.01M19 12h.01',
  x: 'M6 6l12 12M18 6L6 18',
  move: 'M8 4v16M8 4L4.5 7.5M8 4l3.5 3.5M16 20V4M16 20l-3.5-3.5M16 20l3.5-3.5',
};

function Menu({ label, icon, className = 'rx-btn rx-round', children }) {
  const [open, setOpen] = useState(false);
  const box = useRef(null);

  useEffect(() => {
    if (!open) return undefined;
    const close = e => { if (e.type === 'keydown' ? e.key === 'Escape' : !box.current?.contains(e.target)) setOpen(false); };
    document.addEventListener('mousedown', close);
    document.addEventListener('keydown', close);
    return () => { document.removeEventListener('mousedown', close); document.removeEventListener('keydown', close); };
  }, [open]);

  return (
    <div ref={box} style={{ position: 'relative' }}>
      <button type="button" className={className} aria-label={label} title={label} aria-expanded={open} onClick={() => setOpen(o => !o)}>
        <Svg d={icon} />
      </button>
      {open && <div className="rx-menu" onClick={e => { if (e.target.closest('button')) setOpen(false); }}>{children}</div>}
    </div>
  );
}

// Renames a part of the plate when you leave the field or press Enter.
function PartName({ name, onRename }) {
  const [text, setText] = useState(name);
  useEffect(() => setText(name), [name]);
  const isNew = /^New part/.test(name);

  return (
    <input
      value={text}
      autoFocus={isNew}
      onFocus={e => { if (isNew) e.target.select(); }}
      placeholder="Ingredients"
      aria-label="Part of the plate"
      title="Click to name this part of the plate"
      onChange={e => setText(e.target.value)}
      onBlur={() => { if (text.trim() !== name) onRename(text.trim()); }}
      onKeyDown={e => { if (e.key === 'Enter') { e.preventDefault(); e.target.blur(); } }}
    />
  );
}

export default function RecipeDesk({ restaurantId }) {
  const router = useRouter();
  const phone = useIsPhone();
  const { adminFetch } = useAdminFetch();
  const [name, setName] = useState('');
  const [matchMode, setMatchMode] = useState('');
  const [data, setData] = useState(null);
  const latest = useRef(null);
  const [busy, setBusy] = useState(false);
  const busyRef = useRef(false);
  const stop = useRef(false);
  const [looping, setLooping] = useState(false);
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');
  const [tab, setTab] = useState('dish');
  const [query, setQuery] = useState('');
  const [section, setSection] = useState('');
  const [editor, setEditor] = useState(null);
  const [dirty, setDirty] = useState(false);
  const [renaming, setRenaming] = useState(false);
  const [targets, setTargets] = useState({});
  const [ask, setAsk] = useState(null);
  const [sheetsOpen, setSheetsOpen] = useState(false);
  const [matching, setMatching] = useState(null);
  const guard = useLeaveGuard(busy || dirty);
  const opened = useRef(false);
  const file = useRef(null);
  const pane = useRef(null);

  const accept = result => { latest.current = result; setData(result); return result; };

  useEffect(() => {
    let active = true;
    recipeRequest(restaurantId, undefined, true)
      .then(result => { if (active) accept(result); })
      .catch(e => { if (active) setError(e.message); });
    adminFetch('/api/admin/recipe-restaurants')
      .then(r => r.json())
      .then(j => { if (active) setName(j.restaurants?.find(r => r.id === restaurantId)?.name || ''); })
      .catch(() => {});
    return () => { active = false; stop.current = true; };
  }, [restaurantId, adminFetch]);

  // Whether invoices are being matched yet. Changes after a recipe is confirmed.
  const inUse = data?.state.nodes.filter(n => n.published).length;
  useEffect(() => {
    if (inUse == null) return undefined;
    let active = true;
    adminFetch(`/api/admin/invoice-matching-activation?restaurant_id=${restaurantId}`)
      .then(r => r.json())
      .then(j => { if (active) setMatchMode(MATCHING[j.mode] || ''); })
      .catch(() => {});
    return () => { active = false; };
  }, [restaurantId, adminFetch, inUse]);

  // Open the recipe named in the address, once.
  useEffect(() => {
    if (!data || opened.current) return;
    opened.current = true;
    const node = data.state.nodes.find(n => n.id === router.query.recipe);
    if (node) { setEditor(clone(node)); setTab(node.kind); }
  }, [data, router.query.recipe]);

  // Keep the open dish in view in the list, as when stepping through with Next.
  useEffect(() => {
    if (editor?.id && !phone) document.querySelector('.rx-row[aria-current=true]')?.scrollIntoView({ block: 'nearest' });
  }, [editor?.id, phone]);

  useEffect(() => {
    if (!message || busy) return undefined;
    const timer = setTimeout(() => setMessage(''), 6000);
    return () => clearTimeout(timer);
  }, [message, busy]);

  const nodes = useMemo(() => data?.state.nodes || [], [data]);
  const dishes = useMemo(() => nodes.filter(n => n.kind === 'dish'), [nodes]);
  const preps = useMemo(() => nodes.filter(n => n.kind === 'prep'), [nodes]);
  const files = useMemo(() => data?.state.imports || [], [data]);
  const unread = files.filter(f => !f.parsed);
  const loose = useMemo(
    () => files.flatMap(f => (f.items || []).filter(i => !i.adopted).map(item => ({ ...item, path: f.path }))),
    [files]
  );
  const pairs = useMemo(
    () => pairUp(loose, dishes.filter(d => standing(d).pile === 'todo' && !d.draft?.lines?.length)),
    [loose, dishes]
  );

  async function post(body) {
    return accept(await recipeRequest(restaurantId, { revision: latest.current.revision, ...body }, true));
  }

  async function viewOriginal(path) {
    // Open immediately so the browser doesn't block it
    // while the authenticated request is running.
    const tab = window.open('', '_blank');

    if (!tab) {
      setError('Allow pop-ups to view the original recipe.');
      return;
    }

    tab.opener = null;

    try {
      const params = new URLSearchParams({
        restaurant_id: restaurantId,
        path,
      });

      const response = await adminFetch(
        `/api/admin/recipe-document?${params.toString()}`,
        { cache: 'no-store' }
      );

      const result = await response.json();

      if (!response.ok || !result.url) {
        throw new Error(
          result.error || 'Could not open the recipe document.'
        );
      }

      if (!tab.closed) {
        tab.location.replace(result.url);
      }
    } catch (error) {
      if (!tab.closed) tab.close();

      setError(
        error.message || 'Could not open the original recipe.'
      );
    }
  }

  async function run(work) {
    if (busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    setError('');
    setMessage('');
    try {
      await work();
    } catch (e) {
      setError(e.message);
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  }

  function open(node) {
    const go = () => {
      setDirty(false);
      setRenaming(false);
      setError('');
      setEditor(node ? clone(node) : null);
      if (node) setTab(node.kind);
      setAddress(node?.id);
      pane.current?.scrollTo(0, 0);
      if (phone) window.scrollTo(0, 0);
    };
    if (!dirty) return go();
    setAsk({ title: 'Leave without saving?', sub: `Your changes to ${editor.name || 'this recipe'} will be lost.`, yes: 'Leave', danger: true, go });
    return undefined;
  }

  const edit = changes => { setEditor(old => ({ ...old, ...changes })); setDirty(true); };
  const editDraft = changes => { setEditor(old => ({ ...old, draft: { ...old.draft, ...changes } })); setDirty(true); };
  const editLines = change => { setEditor(old => ({ ...old, draft: { ...old.draft, lines: change(old.draft.lines) } })); setDirty(true); };
  const editLine = (index, changes) => editLines(lines => lines.map((l, i) => (i === index ? { ...l, ...changes } : l)));
  const addLine = component => editLines(lines => [...lines, { name: '', quantity: '', unit: 'oz', component }]);

  function chooseItem(index, line, value) {
    const [type, id] = value.split(':');
    const prep = type === 'p' ? nodes.find(n => n.id === id) : null;
    const found = prep || data.ingredients.find(i => i.id === id);
    editLine(index, {
      prep_id: prep ? id : null,
      ingredient_id: prep ? null : id,
      name: found?.name || '',
      // Keep an amount already entered as it is. 1 oz must not become 1 lb.
      unit: goodAmount(line) && goodUnit(line) ? line.unit : (prep ? prep.published?.yield_unit || prep.draft.yield_unit : found?.unit) || 'oz',
      component: partOf(line) || (prep ? found.name : line.component),
    });
  }

  // The sheet covers a whole batch, so divide every amount down to one portion.
  function scaleToPortion({ text, n }) {
    edit({
      notes: String(editor.notes).replace(text, `Scaled to one portion, sheet makes ${n}`),
      draft: {
        ...editor.draft,
        lines: editor.draft.lines.map(l => (goodAmount(l) ? { ...l, quantity: Number((l.quantity / n).toPrecision(3)) } : l)),
      },
    });
  }

  async function save(confirm, node, links) {
    const body = { ...node, draft: { ...node.draft, lines: node.draft.lines.filter(l => l.name || l.quantity) } };
    const result = await post({ action: confirm ? 'confirm' : 'save', node: body, ...(links ? { links } : {}) });
    const saved = result.state.nodes.find(n => n.id === node.id) || result.state.nodes[result.state.nodes.length - 1];
    setDirty(false);
    setRenaming(false);
    setEditor(clone(saved));
    setAddress(saved.id);
    setMessage(!confirm
      ? 'Draft saved.'
      : `${saved.name} is confirmed and in use.${result.released?.length ? ` Also in use: ${result.released.join(', ')}.` : ''}`);
  }

  // Lines that could be more than one ingredient get a choice first.
  async function confirmRecipe() {
    const node = { ...editor, draft: { ...editor.draft, lines: editor.draft.lines.filter(l => l.name || l.quantity) } };
    const result = await post({ action: 'match', node });
    const rows = result.matches || [];

    if (!rows.some(r => r.status === 'check')) {
      await save(true, node);
      return;
    }

    setMatching({
      node,
      rows,
      library: result.library || [],
      picks: rows.map(r => (r.status === 'new' ? '__new' : r.status !== 'check' && r.ingredient ? r.ingredient.id : '')),
    });
  }

  async function approveMatches() {
    const { node, rows, picks } = matching;
    await save(true, node, rows.map((r, i) => ({
      node_id: r.node_id,
      index: r.index,
      ingredient_id: picks[i] === '__new' ? null : picks[i],
    })));
    setMatching(null);
  }

  async function adopt(item, target) {
    const before = new Set(latest.current.state.nodes.map(n => n.id));
    const result = await post({ action: 'adopt', path: item.path, item_id: item.id, target, replace: true });
    const node = result.state.nodes.find(n => (target === 'new-prep' ? !before.has(n.id) : n.id === target));
    if (editor && node?.id === editor.id) setEditor(clone(node));
    setMessage(`${item.name} saved to ${node?.name || 'a new batch prep'}. Review it, then confirm.`);
  }

  function matchSheet(item, target) {
    const node = nodes.find(n => n.id === target);
    if (!node?.draft?.lines?.length) return run(() => adopt(item, target));
    setAsk({
      title: `Replace the draft for ${node.name}?`,
      sub: 'The uploaded recipe takes its place. A recipe already in use stays until you confirm.',
      yes: 'Replace draft',
      go: () => run(() => adopt(item, target)),
    });
    return undefined;
  }

  async function upload(list) {
    const chosen = [...list];
    for (const [i, one] of chosen.entries()) {
      setMessage(`Reading ${one.name}${chosen.length > 1 ? ` (${i + 1} of ${chosen.length})` : ''}…`);
      const mime = MIME[one.name.split('.').pop().toLowerCase()] || one.type;
      const signed = await post({ action: 'sign', mime, size: one.size, name: one.name });
      const { error: failed } = await supabase.storage.from('recipe-books')
        .uploadToSignedUrl(signed.path, signed.token, one, { contentType: mime });
      if (failed) throw failed;
      await post({ action: 'import', path: signed.path, name: one.name });
    }
    setMessage(`${count(chosen.length, 'document')} read. New recipes are ready to review.`);
  }

  // Works through the dishes with no recipe, a few at a time.
  async function fillMenu(action, left) {
    stop.current = false;
    setLooping(true);
    try {
      while (latest.current[left] > 0 && !stop.current) {
        setMessage(`${count(latest.current[left], 'dish', 'dishes')} to go…`);
        await post({ action });
      }
      setMessage(stop.current ? 'Stopped. Everything so far is saved.' : 'Done. Review each one with the kitchen, then confirm.');
    } finally {
      setLooping(false);
    }
  }

  async function setTracked(required) {
    const result = await post({ action: 'recipe_requirement', id: editor.id, required });
    setEditor(clone(result.state.nodes.find(n => n.id === editor.id)));
    setMessage(required ? 'Recipe tracking is on for this dish.' : 'Tracking sales only. No recipe needed.');
  }

  // Keep an open dropdown in view inside the scrolling recipe.
  const reveal = () => setTimeout(() => {
    pane.current?.querySelector('[role=listbox], .rx-menu')?.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
  }, 30);

  if (!data) {
    return (
      <div className="rx">
        <style>{CSS}</style>
        <p role="status" style={{ fontSize: 13.5, color: error ? 'var(--red)' : 'var(--muted)' }}>{error || 'Loading recipes…'}</p>
      </div>
    );
  }

  const needed = dishes.filter(n => !n.no_recipe_required);
  const pile = key => needed.filter(n => standing(n).pile === key);
  const haveRecipe = needed.filter(n => standing(n).pile !== 'todo').length;
  const sectionOf = n => n.section || n.menu_section || n.category || 'Other';
  const sections = [...new Set(needed.map(sectionOf))].map(key => {
    const all = needed.filter(n => sectionOf(n) === key);
    return { key, all: all.length, done: all.filter(n => standing(n).pile === 'done').length, review: all.filter(n => standing(n).pile === 'review').length };
  });

  const q = query.trim().toLowerCase();
  const shown = nodes.filter(n => n.kind === tab
    && (!q || String(n.name).toLowerCase().includes(q))
    && (!section || tab === 'prep' || sectionOf(n) === section));
  const piles = [['review', 'To review'], ['todo', 'Needs a recipe'], ['done', 'Done']]
    .map(([key, title]) => ({ key, title, items: shown.filter(n => standing(n).pile === key) }))
    .filter(p => p.items.length);
  const at = dishes.findIndex(n => n.id === editor?.id);
  const next = [...dishes.slice(at + 1), ...dishes.slice(0, Math.max(at, 0))].find(n => standing(n).pile === 'review');
  const unitOptions = UNITS.map(u => ({ value: u, label: u }));
  const targetOptions = [
    ...dishes.filter(n => !n.no_recipe_required).map(n => ({ value: n.id, label: n.name, group: 'Dishes', meta: n.draft?.lines?.length ? 'has a draft' : '' })),
    { value: 'new-prep', label: 'A new batch prep', group: 'Batch preps' },
    ...preps.map(n => ({ value: n.id, label: n.name, group: 'Batch preps' })),
  ];

  const list = (
    <section className="rx-card" aria-label="Recipes">
      <div className="rx-tabs" role="group" aria-label="Recipe type">
        {[['dish', `Dishes · ${dishes.length}`], ['prep', `Batch preps · ${preps.length}`]].map(([key, text]) => (
          <button key={key} type="button" aria-pressed={tab === key} onClick={() => setTab(key)}>{text}</button>
        ))}
      </div>
      {section && tab === 'dish' && (
        <div style={{ padding: '0 20px 12px', fontSize: 12.5, color: 'var(--muted)' }}>
          Showing {section}. <button type="button" className="rx-link" onClick={() => setSection('')}>Show all</button>
        </div>
      )}
      <div className="rx-scroll">
        {tab === 'prep' && (
          <button type="button" className="rx-row" style={{ color: 'var(--accent-deep)', fontWeight: 700, fontSize: 13.5, borderTop: '1px solid var(--line-soft)' }}
            onClick={() => open({ kind: 'prep', name: '', notes: '', draft: blank() })}>
            + Add a batch prep
          </button>
        )}
        {piles.map(({ key, title, items }) => (
          <div key={key}>
            <div className="rx-group"><span>{title} · {items.length}</span></div>
            {items.map(node => {
              const state = standing(node);
              const lines = (node.draft?.lines?.length ? node.draft : node.published)?.lines?.length || 0;
              const def = node.published || node.draft;
              const sub = node.kind === 'prep'
                ? (def?.yield_quantity ? `Makes ${def.yield_quantity} ${def.yield_unit}` : 'Batch size not set')
                : [sectionOf(node), node.price != null && dollars(node.price)].filter(Boolean).join(' · ');
              const sheet = !lines && Object.values(pairs).includes(node.id);
              return (
                <button key={node.id} type="button" className="rx-row" disabled={busy} aria-current={editor?.id === node.id ? 'true' : undefined} onClick={() => open(node)}>
                  <span style={{ minWidth: 0 }}>
                    <strong>{node.name || 'Untitled'}</strong>
                    <span className="rx-sub">{sub}</span>
                  </span>
                  <span className="rx-end" style={{ color: sheet ? 'var(--accent-deep)' : state.color }}>
                    {sheet ? 'Sheet found' : state.text}
                    {lines > 0 && <span className="rx-sub" style={{ fontWeight: 500 }}>{count(lines, 'ingredient')}</span>}
                  </span>
                </button>
              );
            })}
          </div>
        ))}
        {!shown.length && (
          <p style={{ padding: '18px 20px', fontSize: 13.5, lineHeight: 1.5, color: 'var(--muted)' }}>
            {q ? 'Nothing matches that search.' : tab === 'prep' ? 'Sauces, mash, dressings and anything else made in a batch go here.' : 'The dish list fills in from the menu.'}
          </p>
        )}
      </div>
    </section>
  );

  const overview = (
    <div className="rx-scroll" style={{ display: 'flex', flexDirection: 'column', gap: 18, margin: -10, padding: 10 }}>
      <section className="rx-card rx-pad" style={{ flexShrink: 0 }}>
        <h2>{haveRecipe} of {count(needed.length, 'dish has', 'dishes have')} a recipe</h2>
        <div className="rx-stats">
          {[
            ['To review', pile('review').length, 'check, then confirm'],
            ['Needs a recipe', pile('todo').length, loose.length ? `${count(loose.length, 'sheet')} waiting to be matched` : 'nothing uploaded yet'],
            ['In use', pile('done').length, 'counted in costs'],
          ].map(([title, n, detail]) => (
            <div key={title}>
              <span style={{ fontSize: 13, fontWeight: 700, color: 'var(--muted)' }}>{title}</span>
              <b>{n}</b>
              <span style={{ fontSize: 12.5, color: 'var(--muted)' }}>{detail}</span>
            </div>
          ))}
        </div>
        {sections.length > 1 && (
          <div className="rx-sections">
            {sections.map(s => (
              <button key={s.key} type="button" className="rx-section" aria-pressed={section === s.key} title={`Show ${s.key}`}
                onClick={() => { setTab('dish'); setSection(section === s.key ? '' : s.key); }}>
                <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{s.key}</span>
                <span className="rx-bar">
                  <span style={{ width: `${(s.done / s.all) * 100}%`, background: 'var(--accent-deep)' }} />
                  <span style={{ width: `${(s.review / s.all) * 100}%`, background: 'color-mix(in srgb, var(--accent) 45%, var(--shell))' }} />
                </span>
                <span className="rx-mono" style={{ fontSize: 12, fontWeight: 500, textAlign: 'right', color: 'var(--muted)' }}>{s.done + s.review} of {s.all}</span>
              </button>
            ))}
          </div>
        )}
      </section>

      {(loose.length > 0 || unread.length > 0) && (
        <section className="rx-card rx-pad" style={{ flexShrink: 0, overflow: 'visible' }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline', gap: 12 }}>
            <h3>Match recipe sheets to dishes</h3>
            <button type="button" className="rx-link" onClick={() => setSheetsOpen(true)}>All {files.length} sheets</button>
          </div>
          <p style={{ margin: '4px 0 12px', fontSize: 13, lineHeight: 1.5, color: 'var(--muted)' }}>
            These sheets have a different name than the menu does. Check the dish, then match it.
          </p>
          {unread.map(f => (
            <div key={f.path} className="rx-match">
              <strong style={{ fontSize: 13.5 }}>{f.name}</strong>
              <span style={{ fontSize: 13, color: 'var(--amber)' }}>Not read yet</span>
              <button type="button" className="rx-btn rx-small" disabled={busy} onClick={() => run(() => post({ action: 'import', path: f.path, name: f.name }))}>Read it</button>
            </div>
          ))}
          {loose.map(item => {
            const target = targets[item.id] ?? pairs[item.id] ?? '';
            return (
              <div key={item.id} className="rx-match">
                <span style={{ minWidth: 0 }}>
                  <strong style={{ display: 'block', fontSize: 13.5 }}>
                    {item.name}
                  </strong>

                  <span
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      flexWrap: 'wrap',
                      gap: 8,
                      fontSize: 12,
                      color: 'var(--muted)',
                    }}
                  >
                    {count(item.draft?.lines?.length || 0, 'ingredient')}

                    <span aria-hidden="true">·</span>

                    <button
                      type="button"
                      className="rx-link"
                      style={{ fontSize: 12 }}
                      onClick={() => viewOriginal(item.path)}
                    >
                      View original
                    </button>
                  </span>
                </span>
                <Picker ariaLabel={`Dish for ${item.name}`} value={target} options={targetOptions} placeholder="Choose a dish" disabled={busy}
                  onChange={value => setTargets(old => ({ ...old, [item.id]: value }))} />
                <button type="button" className={`${target ? 'rx-pri' : 'rx-btn'} rx-small`} disabled={busy || !target} onClick={() => matchSheet(item, target)}>Match</button>
              </div>
            );
          })}
        </section>
      )}
    </div>
  );

  let recipe = null;

  if (editor) {
    const state = standing(editor);
    const lines = editor.draft.lines;
    const parts = partsOf(lines);
    const batch = batchPortions(editor);
    const checks = checksOf(editor);
    const hold = data.holds?.[editor.id];
    const special = hold && !/requires owner or admin approval|Review and confirm/i.test(hold) ? hold : '';
    const isPrep = editor.kind === 'prep';
    const suggested = loose.find(i => pairs[i.id] === editor.id);

    const originalFiles = editor.id
      ? files.filter(file =>
          (file.items || []).some(
            item => item.adopted === editor.id
          )
        )
      : [];
    const itemOptions = [
      ...preps.filter(n => n.id !== editor.id).map(n => ({ value: `p:${n.id}`, label: n.name, meta: n.published ? 'batch' : 'confirm first', group: 'Batch preps' })),
      ...data.ingredients.map(i => ({ value: `i:${i.id}`, label: i.name, meta: i.unit, group: 'Ingredients' })),
    ];
    const freshPart = () => {
      let label = 'New part';
      for (let i = 2; parts.some(p => p.name === label); i += 1) label = `New part ${i}`;
      return label;
    };

    recipe = (
      <section className="rx-card" aria-label={editor.name || 'New batch prep'}>
        <div className="rx-scroll rx-pad" ref={pane} onClick={reveal}>
          <div style={{ display: 'flex', alignItems: 'flex-start', gap: 12 }}>
            <div style={{ flex: 1, minWidth: 0 }}>
              <div style={{ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 10 }}>
                {renaming || !editor.id
                  ? <input className="rx-title" autoFocus aria-label="Name" placeholder="Batch prep name" value={editor.name} onChange={e => edit({ name: e.target.value })} />
                  : <h2>{editor.name}</h2>}
                {editor.id && (
                  <span className="rx-pill" style={dirty ? { background: 'var(--accent-tint)', color: 'var(--accent-deep)' } : { background: state.bg, color: state.color }}>
                    {dirty ? 'Unsaved changes' : state.text}
                  </span>
                )}
              </div>
              <p style={{ marginTop: 5, fontSize: 13.5, color: 'var(--muted)' }}>
                {isPrep
                  ? 'Batch prep · dishes use a portion of the finished batch'
                  : [sectionOf(editor), editor.price != null && `${dollars(editor.price)} on the menu`, lines.length > 0 && count(lines.length, 'ingredient')].filter(Boolean).join(' · ')}
              </p>
              {editor.description && <p style={{ marginTop: 8, maxWidth: 620, fontSize: 13.5, lineHeight: 1.5 }}>{editor.description}</p>}

              {originalFiles.length > 0 && (
                <div
                  style={{
                    display: 'flex',
                    flexDirection: 'column',
                    gap: 8,
                    marginTop: 14,
                  }}
                >
                  {originalFiles.map(file => (
                    <div
                      key={file.path}
                      style={{
                        display: 'flex',
                        alignItems: 'center',
                        flexWrap: 'wrap',
                        gap: 10,
                      }}
                    >
                      <button
                        type="button"
                        className="rx-btn rx-small"
                        onClick={() => viewOriginal(file.path)}
                      >
                        <Svg d="M14 3h7v7M21 3l-10 10M10 3H5a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-5" />
                        View original
                      </button>

                      <span
                        style={{
                          fontSize: 12,
                          color: 'var(--muted)',
                          overflowWrap: 'anywhere',
                        }}
                      >
                        {file.name}
                      </span>
                    </div>
                  ))}
                </div>
              )}
            </div>
            {editor.id && (
              <Menu label="More for this recipe" icon={D.dots}>
                <button type="button" onClick={() => setRenaming(true)}>Rename</button>
                {!isPrep && !editor.published && (
                  <button type="button" disabled={dirty} onClick={() => run(() => setTracked(!!editor.no_recipe_required))}>
                    {editor.no_recipe_required ? 'Track a recipe' : 'Track sales only'}
                  </button>
                )}
                {!isPrep && (
                  <button type="button" onClick={() => setAsk({
                    title: 'Go back to the recipe on the menu item?',
                    sub: 'This draft and its batch links are replaced with the recipe saved on the dish.',
                    yes: 'Replace draft',
                    danger: true,
                    go: () => run(async () => {
                      const result = await post({ action: 'refresh', id: editor.id });
                      setDirty(false);
                      setEditor(clone(result.state.nodes.find(n => n.id === editor.id)));
                    }),
                  })}>Reload the saved recipe</button>
                )}
              </Menu>
            )}
            <button type="button" className="rx-btn rx-round" aria-label="Close recipe" onClick={() => open(null)}><Svg d={D.x} /></button>
          </div>

          {batch && !editor.no_recipe_required && (
            <div className="rx-check">
              <span><b>This sheet makes {batch.n} portions.</b> The amounts below are for the whole batch, not one plate.</span>
              <button type="button" className="rx-btn rx-small" disabled={busy} onClick={() => scaleToPortion(batch)}>Scale to one portion</button>
            </div>
          )}
          {!!lines.length && (checks.length > 0 || special) && (
            <div className="rx-check"><span>{[checks.length > 0 && `${cap(checks.join(' and '))}.`, special].filter(Boolean).join(' ')}</span></div>
          )}

          {editor.no_recipe_required ? (
            <p style={{ marginTop: 22, fontSize: 14, lineHeight: 1.55, color: 'var(--muted)' }}>
              This dish is tracked for sales only, so it needs no recipe. Choose Track a recipe in the menu above to change that.
            </p>
          ) : (
            <fieldset disabled={busy} style={{ border: 0, minWidth: 0 }}>
              {isPrep && (
                <div style={{ marginTop: 18, display: 'flex', alignItems: 'center', gap: 10, fontSize: 14, fontWeight: 700 }}>
                  One batch makes
                  <input className="rx-qty" style={{ width: 92 }} type="number" min="0" step="any" aria-label="Finished yield" value={editor.draft.yield_quantity ?? ''} onChange={e => editDraft({ yield_quantity: e.target.value })} />
                  <Picker style={{ width: 110 }} ariaLabel="Yield unit" search={false} value={normalizeUnit(editor.draft.yield_unit)} text={normalizeUnit(editor.draft.yield_unit)} options={unitOptions} onChange={value => editDraft({ yield_unit: value })} />
                </div>
              )}

              {!lines.length && !isPrep && (
                <div style={{ marginTop: 22, padding: '20px 22px', borderRadius: 14, background: 'var(--accent-tint)' }}>
                  <h3>{suggested ? 'We have a sheet that looks like this one' : 'No recipe yet'}</h3>
                  <p style={{ margin: '4px 0 14px', fontSize: 13.5, lineHeight: 1.5, color: 'var(--muted)' }}>
                    {suggested
                      ? `“${suggested.name}” has ${count(suggested.draft?.lines?.length || 0, 'ingredient')}.`
                      : 'Start with the main item, then add what goes around it.'}
                  </p>
                  <div style={{ display: 'flex', flexWrap: 'wrap', gap: 10 }}>
                    {suggested && <button type="button" className="rx-pri rx-small" onClick={() => matchSheet(suggested, editor.id)}>Use this sheet</button>}
                    {loose.length > 0 && (
                      <Picker style={{ width: 230 }} ariaLabel="Use another sheet" placeholder={suggested ? 'Use another sheet' : 'Use an uploaded sheet'} value=""
                        options={loose.map(i => ({ value: i.id, label: i.name }))}
                        onChange={id => matchSheet(loose.find(i => i.id === id), editor.id)} />
                    )}
                  </div>
                </div>
              )}

              {parts.map((part, p) => (
                <div key={part.rows[0][1]} className="rx-part">
                  {!isPrep && (
                    <div className="rx-parthead">
                      <i style={{ background: SHADES[Math.min(p, SHADES.length - 1)] }} />
                      <PartName name={cap(part.name)} onRename={value => editLines(all => all.map((l, i) => (part.rows.some(r => r[1] === i) ? { ...l, component: value } : l)))} />
                      <button type="button" className="rx-link" style={{ fontSize: 12.5 }} aria-label={`Add an ingredient to ${part.name || 'the recipe'}`} onClick={() => addLine(part.name)}>+ Add</button>
                    </div>
                  )}
                  {part.rows.map(([line, index]) => {
                    const prep = line.prep_id && preps.find(n => n.id === line.prep_id);
                    const made = prep && (prep.published || prep.draft);
                    return (
                      <div key={index} className="rx-line">
                        <div className="rx-name" style={{ minWidth: 0 }}>
                          <Picker ariaLabel={`Ingredient ${index + 1}`} text={cap(line.name)} placeholder="Choose or type an ingredient"
                            value={line.prep_id ? `p:${line.prep_id}` : line.ingredient_id ? `i:${line.ingredient_id}` : ''}
                            options={itemOptions}
                            onChange={value => chooseItem(index, line, value)}
                            onCreate={value => editLine(index, { prep_id: null, ingredient_id: null, name: value })} />
                          {prep && (
                            <button type="button" className="rx-link" style={{ fontSize: 12 }} onClick={() => open(prep)}>
                              {made?.yield_quantity ? `From a ${made.yield_quantity} ${made.yield_unit} batch` : 'Batch size not set'} · see what’s in it
                            </button>
                          )}
                        </div>
                        <input className={`rx-qty${goodAmount(line) ? '' : ' rx-warn'}`} type="number" min="0" step="any" inputMode="decimal" placeholder="Amt"
                          aria-label={`${line.name || 'Line'} amount`} value={line.quantity ?? ''} onChange={e => editLine(index, { quantity: e.target.value })} />
                        <div className={goodUnit(line) ? undefined : 'rx-warn'}>
                          <Picker ariaLabel={`${line.name || 'Line'} unit`} search={false} value={normalizeUnit(line.unit)} text={normalizeUnit(line.unit)}
                            options={unitOptions} onChange={value => editLine(index, { unit: value })} />
                        </div>
                        <div className="rx-icons">
                          {!isPrep && parts.length > 1 ? (
                            <Menu label={`Move ${line.name || 'line'}`} icon={D.move} className="rx-icon">
                              <p>Move to</p>
                              {parts.filter(other => other !== part).map(other => (
                                <button key={other.key} type="button" onClick={() => editLine(index, { component: other.name || 'Recipe' })}>{cap(other.name) || 'Ingredients'}</button>
                              ))}
                            </Menu>
                          ) : null}
                          <button type="button" className="rx-icon" aria-label={`Remove ${line.name || 'line'}`} title="Remove" onClick={() => editLines(all => all.filter((_, i) => i !== index))}><Svg d={D.x} size={14} /></button>
                        </div>
                      </div>
                    );
                  })}
                  {isPrep && <button type="button" className="rx-link" style={{ marginTop: 12 }} onClick={() => addLine('')}>+ Add ingredient</button>}
                </div>
              ))}

              {isPrep && !lines.length && (
                <button type="button" className="rx-link" style={{ marginTop: 18 }} onClick={() => addLine('')}>+ Add the first ingredient</button>
              )}

              {!isPrep && (
                <div style={{ marginTop: 22, display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 8 }}>
                  <span style={{ marginRight: 4, fontSize: 13, color: 'var(--muted)' }}>Add a part</span>
                  {PARTS.filter(x => !parts.some(p => p.name.toLowerCase() === x.toLowerCase())).map(x => (
                    <button key={x} type="button" className="rx-btn rx-small" onClick={() => addLine(x)}>{x}</button>
                  ))}
                  <button type="button" className="rx-btn rx-small" onClick={() => addLine(freshPart())}>Other</button>
                </div>
              )}

              <details style={{ marginTop: 22 }}>
                <summary style={{ fontSize: 13, fontWeight: 700, color: 'var(--muted)', cursor: 'pointer' }}>Notes{editor.source === 'upload' ? ' from the sheet' : ''}</summary>
                <textarea className="rx-notes" aria-label="Notes" value={editor.notes || ''} onChange={e => edit({ notes: e.target.value })} />
              </details>
            </fieldset>
          )}
        </div>

        {!editor.no_recipe_required && (
          <div className="rx-foot">
            <span>
              {editor.published && !dirty && state.pile === 'done'
                ? 'This recipe is in use.'
                : editor.published ? 'The old recipe stays in use until you confirm.' : 'Costs don’t change until you confirm.'}
            </span>
            {next && !dirty && <button type="button" className="rx-btn" disabled={busy} title={next.name} onClick={() => open(next)}>Next to review</button>}
            {(dirty || !editor.id) && <button type="button" className="rx-btn" disabled={busy || !editor.name.trim()} onClick={() => run(() => save(false, editor))}>Save draft</button>}
            {lines.length > 0 && (dirty || state.pile !== 'done') && (
              <button type="button" className="rx-pri" disabled={busy || checks.length > 0 || !!batch || !editor.name.trim()} onClick={() => run(confirmRecipe)}>
                {busy ? 'Working…' : isPrep ? 'Confirm batch' : 'Confirm recipe'}
              </button>
            )}
          </div>
        )}
      </section>
    );
  }

  const left = matching ? matching.picks.filter(p => !p).length : 0;

  return (
    <div className="rx">
      <style>{CSS}</style>

      <div className="rx-head">
        <div>
          {!phone && <Link className="rx-back" href={`/admin/restaurants/${restaurantId}`}>‹ Restaurant</Link>}
          <h1>{name || 'Recipes & prep'} {name && <span>recipes &amp; prep</span>}</h1>
        </div>
        <div className="rx-tools">
          <input className="rx-search" type="search" placeholder="Search dishes" aria-label="Search recipes" value={query} onChange={e => setQuery(e.target.value)} />
          <button type="button" className="rx-pri" disabled={busy || dirty} onClick={() => file.current.click()}><Svg d={D.upload} />Upload{phone ? '' : ' recipes'}</button>
          <input ref={file} type="file" multiple hidden accept=".pdf,.jpg,.jpeg,.png,.webp,.txt,.csv,.xlsx,.xlsm"
            onChange={e => { const chosen = [...e.target.files]; e.target.value = ''; if (chosen.length) run(() => upload(chosen)); }} />
          <Menu label="More" icon={D.dots}>
            {data.draftLeft > 0 && (
              <button type="button" disabled={busy || dirty} onClick={() => setAsk({
                title: `Draft ${count(data.draftLeft, 'dish', 'dishes')} from the menu?`,
                sub: 'OptiMenu estimates a recipe for each dish that has none. Estimates stay out of costs until you confirm them.',
                yes: 'Start drafting',
                go: () => run(() => fillMenu('assist', 'draftLeft')),
              })}>Draft {count(data.draftLeft, 'missing dish', 'missing dishes')}</button>
            )}
            {data.skeletonLeft > 0 && <button type="button" disabled={busy || dirty} onClick={() => run(() => fillMenu('skeleton', 'skeletonLeft'))}>List ingredients, no amounts</button>}
            {files.length > 0 && <button type="button" onClick={() => setSheetsOpen(true)}>All uploaded sheets <span style={{ color: 'var(--faint)' }}>{files.length}</span></button>}
            {data.state.assistance === 'requested' && <button type="button" disabled={busy || dirty} onClick={() => run(async () => { await post({ action: 'complete' }); setMessage('Kitchen follow-up marked done.'); })}>Mark follow-up done</button>}
            <p>How they add recipes</p>
            {METHODS.map(([key, text]) => (
              <button key={key} type="button" disabled={busy || dirty || data.state.method === key} style={data.state.method === key ? { opacity: 1 } : undefined}
                onClick={() => setAsk({
                  title: `Switch to “${text}”?`,
                  sub: key === 'assisted' ? 'OptiMenu starts drafting the dishes that have no recipe. Confirmed recipes never change.' : 'This changes what the owner sees on their recipes page. Confirmed recipes never change.',
                  yes: 'Switch',
                  go: () => run(() => post({ action: 'method', method: key })),
                })}>{text}{data.state.method === key && <span style={{ color: 'var(--accent-deep)' }}>✓</span>}</button>
            ))}
            {matchMode && <><p>Invoice matching</p><div style={{ padding: '0 11px 8px', fontSize: 12.5, color: 'var(--muted)' }}>{matchMode}</div></>}
          </Menu>
        </div>
      </div>

      {phone
        ? (recipe || <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>{overview}{list}</div>)
        : <div className="rx-body">{list}{recipe || overview}</div>}

      {(error || message || (busy && looping)) && (
        <div className="rx-toast" role="status" aria-live="polite" style={error ? { background: 'var(--red)', color: '#fff' } : undefined}>
          <span>{error || message || 'Working…'}</span>
          {busy && looping && <button type="button" onClick={() => { stop.current = true; }}>Stop</button>}
          {!busy && <button type="button" onClick={() => { setError(''); setMessage(''); }}>Close</button>}
        </div>
      )}

      {matching && (
        <Dialog title={`Match ingredients · ${matching.node.name}`} width={780} onClose={() => { if (!busy) setMatching(null); }}
          sub="A few of these could be more than one product. Pick the right one. New ingredients get their price from invoices.">
          <div>
            {matching.rows.map((r, i) => {
              const known = new Set([r.ingredient?.id, ...r.candidates.map(c => c.id)].filter(Boolean));
              const price = c => (c.price != null ? `$${Number(c.price).toFixed(2)}/${c.unit}` : 'no price');
              const extra = r.node_id !== (matching.node.id || '__new');
              return (
                <div key={i} className="rx-match">
                  <span style={{ minWidth: 0 }}>
                    <strong style={{ display: 'block', fontSize: 13.5 }}>{cap(r.name)}</strong>
                    <span style={{ fontSize: 12, color: r.note ? 'var(--amber)' : 'var(--muted)' }}>{r.note || `${r.quantity} ${r.unit}${extra ? ` · ${r.node_name}` : ''}`}</span>
                  </span>
                  <Picker ariaLabel={`Ingredient for ${r.name}`} value={matching.picks[i]} placeholder="Choose what they buy"
                    options={[
                      ...[r.ingredient, ...r.candidates.filter(c => c.id !== r.ingredient?.id)].filter(Boolean).map(c => ({ value: c.id, label: c.name, meta: price(c), group: 'Suggested' })),
                      { value: '__new', label: `New ingredient: ${r.name}`, group: 'New' },
                      ...matching.library.filter(c => !known.has(c.id)).map(c => ({ value: c.id, label: c.name, meta: price(c), group: 'All ingredients' })),
                    ]}
                    onChange={value => setMatching(m => ({ ...m, picks: m.picks.map((p, j) => (j === i ? value : p)) }))} />
                  <span className="rx-pill" style={matching.picks[i] ? { background: 'var(--green-tint)', color: 'var(--green)' } : { background: 'var(--amber-tint)', color: 'var(--amber)' }}>{matching.picks[i] ? 'Set' : 'Choose'}</span>
                </div>
              );
            })}
          </div>
          {error && <p role="alert" style={{ fontSize: 13, color: 'var(--red)' }}>{error}</p>}
          <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
            <button type="button" className="rx-btn" disabled={busy} onClick={() => setMatching(null)}>Cancel</button>
            <button type="button" className="rx-pri" disabled={busy || left > 0} onClick={() => run(approveMatches)}>{busy ? 'Saving…' : left ? `${left} left to choose` : 'Confirm recipe'}</button>
          </div>
        </Dialog>
      )}

      {sheetsOpen && (
        <Dialog
          title={`${count(files.length, 'uploaded sheet')}`}
          width={720}
          onClose={() => setSheetsOpen(false)}
          showCloseButton
        >
          <div>
            {files.map(f => (
              <div
                key={f.path}
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  flexWrap: 'wrap',
                  gap: 14,
                  padding: '12px 0',
                  borderTop: '1px solid var(--line-soft)',
                  fontSize: 13.5,
                }}
              >
                <span
                  style={{
                    flex: '1 1 180px',
                    minWidth: 0,
                    fontWeight: 600,
                    overflowWrap: 'anywhere',
                  }}
                >
                  {f.name}
                </span>

                <span
                  style={{
                    flexShrink: 0,
                    fontSize: 12.5,
                    color: 'var(--muted)',
                  }}
                >
                  {!f.parsed
                    ? 'Not read yet'
                    : !(f.items || []).length
                      ? 'No recipe found'
                      : f.items.every(i => i.adopted)
                        ? 'Matched'
                        : 'To match'}
                </span>

                <button
                  type="button"
                  className="rx-btn rx-small"
                  onClick={() => viewOriginal(f.path)}
                >
                  <Svg d="M14 3h7v7M21 3l-10 10M10 3H5a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-5" />
                  View original
                </button>
              </div>
            ))}
          </div>
        </Dialog>
      )}

      {ask && <Confirm title={ask.title} sub={ask.sub} yes={ask.yes} danger={ask.danger} onClose={() => setAsk(null)} onYes={() => { const { go } = ask; setAsk(null); go(); }} />}

      <LeaveGuardModal open={!!guard.pendingUrl} title="Recipe changes are not saved" body="Save this draft before you leave, or the changes are lost." onStay={guard.stay} onLeave={guard.leave} />
    </div>
  );
}