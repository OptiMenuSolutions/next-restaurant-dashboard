// pages/terms.js
// Marketing site: Terms of Service. Phones get the mobile layout, everything else the desktop one.
// Its dates are legal dates, so they are never shifted.
import LandingPage from '../components/landing/LandingPage';
import { landingProps } from '../lib/landing/layout';
import desktop from '../lib/landing/content/terms-desktop';
import mobile from '../lib/landing/content/terms-mobile';

export default function Terms({ page }) {
  return <LandingPage page={page} />;
}

export async function getServerSideProps(ctx) {
  return landingProps(ctx, desktop, mobile, { dates: false });
}
