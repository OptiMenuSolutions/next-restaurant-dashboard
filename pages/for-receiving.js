// pages/for-receiving.js
// Marketing site: For Receiving. Phones get the mobile layout, everything else the desktop one.
import LandingPage from '../components/landing/LandingPage';
import { landingProps } from '../lib/landing/layout';
import desktop from '../lib/landing/content/for-receiving-desktop';
import mobile from '../lib/landing/content/for-receiving-mobile';

export default function ForReceiving({ page }) {
  return <LandingPage page={page} />;
}

export async function getServerSideProps(ctx) {
  return landingProps(ctx, desktop, mobile);
}
