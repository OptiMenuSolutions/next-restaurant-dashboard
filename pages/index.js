// pages/index.js
// Marketing site: Overview: the landing page. Phones get the mobile layout, everything else the desktop one.
import LandingPage from '../components/landing/LandingPage';
import { landingProps } from '../lib/landing/layout';
import desktop from '../lib/landing/content/index-desktop';
import mobile from '../lib/landing/content/index-mobile';

export default function Home({ page }) {
  return <LandingPage page={page} />;
}

export async function getServerSideProps(ctx) {
  return landingProps(ctx, desktop, mobile);
}
