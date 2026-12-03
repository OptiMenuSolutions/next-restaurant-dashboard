// lib/landing/dates.js
// Keeps the example dates on the landing pages current.
//
// The example story is written as if tonight is Friday, Nov 20, 2026: the
// salmon arrives Tuesday, the picks go out Friday, the results land Saturday.
// Every date and weekday in that story is shifted so "tonight" is today and
// everything else keeps its distance from it (the invoice is today minus 3,
// the results are tomorrow, and so on). Runs on the server for each request.

const ANCHOR = Date.UTC(2026, 10, 20); // Fri, Nov 20, 2026 = "tonight" in the story
const DAY = 86400000;
const ANCHOR_WEEKDAY = 5; // Friday

const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const LETTERS = ['S', 'M', 'T', 'W', 'T', 'F', 'S'];

const WD = '(?:Sunday|Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sun|Mon|Tue|Wed|Thu|Fri|Sat)';
const MO = '(?:January|February|March|April|May|June|July|August|September|October|November|December|Jan|Feb|Mar|Apr|Jun|Jul|Aug|Sep|Sept|Oct|Nov|Dec)';
// One pass, longest form first: a full date (with or without its weekday),
// then a weekday on its own, then "November" on its own.
const TOKEN = new RegExp(
  `\\b(?:(${WD})(,?\\s+))?(${MO})\\.?(\\s+)(\\d{1,2})\\b(?!:)|\\b(${WD})(?![a-z])|\\b(November|NOVEMBER|Nov|NOV)\\b`,
  'gi'
);

// Phrases that only read right on the original Friday.
const PHRASES = [
  [/by the weekend/g, 'by tomorrow'],
];

// The date (UTC midnight) it is today in the given time zone.
export function landingToday(timeZone = 'America/New_York', now = new Date()) {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-US', { timeZone, year: 'numeric', month: 'numeric', day: 'numeric' })
      .formatToParts(now)
      .map((p) => [p.type, p.value])
  );
  return Date.UTC(Number(parts.year), Number(parts.month) - 1, Number(parts.day));
}

function matchCase(sample, word) {
  if (sample === sample.toUpperCase()) return word.toUpperCase();
  if (sample === sample.toLowerCase()) return word.toLowerCase();
  return word;
}

function nameLike(sample, full) {
  // Same length style as the original: "Friday" stays a full name, "Fri" stays three letters.
  const out = sample.length > 4 ? full : full.slice(0, 3);
  return matchCase(sample, out);
}

function weekdayIndex(word) {
  const w = word.slice(0, 3).toLowerCase();
  return WEEKDAYS.findIndex((d) => d.slice(0, 3).toLowerCase() === w);
}

function monthIndex(word) {
  const m = word.slice(0, 3).toLowerCase();
  return MONTHS.findIndex((d) => d.slice(0, 3).toLowerCase() === m);
}

function shiftText(text, today) {
  const todayDate = new Date(today);
  const todayWeekday = todayDate.getUTCDay();
  let out = text;
  for (const [re, to] of PHRASES) out = out.replace(re, to);
  return out.replace(TOKEN, (all, wd, sep, mo, gap, day, wdAlone, novAlone) => {
    if (mo) {
      if (mo === mo.toLowerCase()) return all;
      const month = monthIndex(mo);
      const year = month >= 6 ? 2026 : 2027; // the story runs Nov 2026 into early 2027
      const offset = Math.round((Date.UTC(year, month, Number(day)) - ANCHOR) / DAY);
      const d = new Date(today + offset * DAY);
      const monthOut = nameLike(mo, MONTHS[d.getUTCMonth()]);
      const dayOut = String(d.getUTCDate());
      const wdOut = wd ? nameLike(wd, WEEKDAYS[d.getUTCDay()]) + sep : '';
      return wdOut + monthOut + gap + dayOut;
    }
    if (wdAlone) {
      if (wdAlone === wdAlone.toLowerCase()) return all; // "sat", "wed" as ordinary words
      const shifted = (todayWeekday + weekdayIndex(wdAlone) - ANCHOR_WEEKDAY + 7) % 7;
      return nameLike(wdAlone, WEEKDAYS[shifted]);
    }
    if (novAlone) return nameLike(novAlone, MONTHS[todayDate.getUTCMonth()]);
    return all;
  });
}

// Day-letter rows under the sales bars read F S S M T W T (the seven days
// before the Friday). They become the seven days before today.
function shiftLetterRows(html, today) {
  const start = new Date(today - 7 * DAY).getUTCDay();
  const row = Array.from({ length: 7 }, (_, i) => LETTERS[(start + i) % 7]);
  return html.replace(
    /((?:<span[^>]*>\s*)F(\s*<\/span>\s*<span[^>]*>\s*)S\2S\2M\2T\2W\2T(\s*<\/span>))/g,
    (all) => {
      let i = 0;
      return all.replace(/(<span[^>]*>\s*)([FSMTW])(\s*<\/span>)/g, (m, a, _l, b) => a + row[i++] + b);
    }
  );
}

// Shift every example date in a page's HTML so the story happens today.
export function shiftLandingDates(html, today = landingToday()) {
  let out = shiftLetterRows(html, today);
  // Text between tags, plus the few attributes people read (alt, aria-label, title).
  out = out.replace(/>([^<]+)</g, (m, text) => '>' + shiftText(text, today) + '<');
  out = out.replace(/\b(alt|aria-label|title)="([^"]*)"/g, (m, attr, val) => `${attr}="${shiftText(val, today)}"`);
  return out;
}
