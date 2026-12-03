// components/landing/LandingPage.js
// Renders one page of the marketing site (/, /how-it-picks, /pricing ...).
//
// Each page arrives from getServerSideProps already built: its HTML, its
// styles and the small script that runs its animations. The styles are all
// scoped under .lp-root, and the reset below clears the app's global styles
// (Tailwind's base layer and globals.css) inside the page, so the site looks
// exactly like the approved design without touching the dashboard's styles.
// SVG icons and hidden elements are left out of the reset: their attributes
// (fill, stroke, hidden) would be wiped along with the app's styles.
import Head from 'next/head';
import { useEffect } from 'react';

const RESET = `
.lp-root :where(*:not(svg, svg *, [hidden])){all:revert}
.lp-root :where(svg){display:revert;vertical-align:revert;margin:revert;padding:revert;border:revert}
.lp-root{display:block;color-scheme:light;line-height:normal;font-feature-settings:normal;font-variation-settings:normal;tab-size:8;-webkit-tap-highlight-color:initial}
`;

export default function LandingPage({ page }) {
  // Run the page script once the HTML is on screen. The short delay keeps
  // React's development double-mount from running it twice.
  useEffect(() => {
    if (!page.script) return undefined;
    let el = null;
    const timer = setTimeout(() => {
      el = document.createElement('script');
      el.text = page.script;
      document.body.appendChild(el);
    }, 0);
    return () => {
      clearTimeout(timer);
      if (!el) return;
      if (typeof window.__lpCleanup === 'function') {
        try { window.__lpCleanup(); } catch (e) { /* page already gone */ }
      }
      window.__lpCleanup = null;
      el.remove();
    };
  }, [page.script]);

  return (
    <>
      <Head>
        <title>{page.title}</title>
        <link rel="preconnect" href="https://fonts.googleapis.com" />
        <link rel="preconnect" href="https://fonts.gstatic.com" crossOrigin="" />
        {page.fonts.map((href) => <link key={href} rel="stylesheet" href={href} />)}
      </Head>
      <style dangerouslySetInnerHTML={{ __html: RESET + page.css.join('\n') }} />
      <div className="lp-root" dangerouslySetInnerHTML={{ __html: page.html }} />
    </>
  );
}
