// pages/for-staff.js
// Marketing site: For Staff. Phones get the mobile layout, everything else the desktop one.
import LandingPage from '../components/landing/LandingPage';
import { landingProps } from '../lib/landing/layout';
import desktop from '../lib/landing/content/for-staff-desktop';
import mobile from '../lib/landing/content/for-staff-mobile';

export default function ForStaff({ page }) {
  return <LandingPage page={page} />;
}

export async function getServerSideProps(ctx) {
  return landingProps(ctx, desktop, mobile);
}
