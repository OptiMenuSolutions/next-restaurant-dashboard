// pages/how-it-picks.js
// Marketing site: How It Picks. Phones get the mobile layout, everything else the desktop one.
import LandingPage from '../components/landing/LandingPage';
import { landingProps } from '../lib/landing/layout';
import desktop from '../lib/landing/content/how-it-picks-desktop';
import mobile from '../lib/landing/content/how-it-picks-mobile';

export default function HowItPicks({ page }) {
  return <LandingPage page={page} />;
}

export async function getServerSideProps(ctx) {
  return landingProps(ctx, desktop, mobile);
}
