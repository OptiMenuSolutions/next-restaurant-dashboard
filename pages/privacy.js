// pages/privacy.js
// Marketing site: Privacy Policy. Phones get the mobile layout, everything else the desktop one.
// Its dates are legal dates, so they are never shifted.
import LandingPage from '../components/landing/LandingPage';
import { landingProps } from '../lib/landing/layout';
import desktop from '../lib/landing/content/privacy-desktop';
import mobile from '../lib/landing/content/privacy-mobile';

export default function Privacy({ page }) {
  return <LandingPage page={page} />;
}

export async function getServerSideProps(ctx) {
  return landingProps(ctx, desktop, mobile, { dates: false });
}
