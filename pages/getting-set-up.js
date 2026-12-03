// pages/getting-set-up.js
// Marketing site: Getting Set Up. Phones get the mobile layout, everything else the desktop one.
import LandingPage from '../components/landing/LandingPage';
import { landingProps } from '../lib/landing/layout';
import desktop from '../lib/landing/content/getting-set-up-desktop';
import mobile from '../lib/landing/content/getting-set-up-mobile';

export default function GettingSetUp({ page }) {
  return <LandingPage page={page} />;
}

export async function getServerSideProps(ctx) {
  return landingProps(ctx, desktop, mobile);
}
