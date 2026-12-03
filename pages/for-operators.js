// pages/for-operators.js
// Marketing site: For Operators. Phones get the mobile layout, everything else the desktop one.
import LandingPage from '../components/landing/LandingPage';
import { landingProps } from '../lib/landing/layout';
import desktop from '../lib/landing/content/for-operators-desktop';
import mobile from '../lib/landing/content/for-operators-mobile';

export default function ForOperators({ page }) {
  return <LandingPage page={page} />;
}

export async function getServerSideProps(ctx) {
  return landingProps(ctx, desktop, mobile);
}
