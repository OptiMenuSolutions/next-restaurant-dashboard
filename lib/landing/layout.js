// lib/landing/layout.js
// Picks the phone or desktop layout of a marketing page and fills in today's dates.
//
// Phones get the mobile layout. Tablets and computers get the desktop layout,
// which also reflows for narrow windows. Add ?layout=mobile or
// ?layout=desktop to any page URL to force one, which is handy for checking.
import { landingToday, shiftLandingDates } from './dates';

const PHONE = /iPhone|iPod|Android.+Mobile|Windows Phone|IEMobile|Opera Mini|BlackBerry|webOS/i;

export function wantsMobile(req, query = {}) {
  if (query.layout === 'mobile') return true;
  if (query.layout === 'desktop') return false;
  if (req.headers['sec-ch-ua-mobile'] === '?1') return true;
  return PHONE.test(req.headers['user-agent'] || '');
}

// getServerSideProps for a marketing page. `dates: false` keeps the page's
// dates exactly as written (the Privacy Policy and Terms).
export function landingProps({ req, res, query }, desktop, mobile, { dates = true } = {}) {
  const page = wantsMobile(req, query) ? mobile : desktop;
  const html = dates ? shiftLandingDates(page.html, landingToday('America/New_York')) : page.html;
  res.setHeader('Vary', 'User-Agent, Sec-CH-UA-Mobile');
  return { props: { page: { title: page.title, fonts: page.fonts, css: page.css, html, script: page.script } } };
}
