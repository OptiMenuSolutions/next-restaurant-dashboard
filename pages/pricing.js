// pages/pricing.js
// Marketing site: Pricing. Phones get the mobile layout, everything else the desktop one.
import LandingPage from '../components/landing/LandingPage';
import { landingProps } from '../lib/landing/layout';
import desktop from '../lib/landing/content/pricing-desktop';
import mobile from '../lib/landing/content/pricing-mobile';

export default function Pricing({ page }) {
  return <LandingPage page={page} />;
}

export async function getServerSideProps(ctx) {
  return landingProps(ctx, desktop, mobile);
}
