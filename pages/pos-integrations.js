// pages/pos-integrations.js
// Marketing site: POS Integrations. Phones get the mobile layout, everything else the desktop one.
import LandingPage from '../components/landing/LandingPage';
import { landingProps } from '../lib/landing/layout';
import desktop from '../lib/landing/content/pos-integrations-desktop';
import mobile from '../lib/landing/content/pos-integrations-mobile';

export default function PosIntegrations({ page }) {
  return <LandingPage page={page} />;
}

export async function getServerSideProps(ctx) {
  return landingProps(ctx, desktop, mobile);
}
