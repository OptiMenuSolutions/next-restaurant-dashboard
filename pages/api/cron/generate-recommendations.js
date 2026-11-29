// pages/api/cron/generate-recommendations.js
// Nightly cron job — runs at 6am ET (11:00 UTC) via Vercel Cron.
// Generates Tonight's Dish recommendations for every restaurant.
//
// SETUP REQUIRED:
//   Add CRON_SECRET to your Vercel environment variables.
//   Set it to any long random string (e.g. openssl rand -hex 32).
//   Vercel will send this automatically in the Authorization header.
//   Never expose this value publicly.

import { createClient } from '@supabase/supabase-js';
import { generateForRestaurant } from '../ai-recommendations';
import { sendCronAlert } from '../../../lib/cronAlert';
import { withJobRun } from '../../../lib/admin/jobRun';

const supabase = createClient(
  process.env.NEXT_PUBLIC_SUPABASE_URL,
  process.env.SUPABASE_SERVICE_ROLE_KEY
);

// Matches SAMPLE_RESTAURANT_ID in lib/seedSampleData.js exactly. It was used
// below without being defined, which crashed this job before it ran.
const SAMPLE_RESTAURANT_ID = '00000000-0000-0000-0000-000000000001';

export async function handleGenerateRecommendations(req, res, {
  db = supabase,
  generate = generateForRestaurant,
  alert = sendCronAlert,
  pause = ms => new Promise(resolve => setTimeout(resolve, ms)),
} = {}) {
  if (req.method !== 'GET') return res.status(405).json({ message: 'Method not allowed' });

  // Verify cron secret
  const authHeader = req.headers.authorization;
  if (authHeader !== `Bearer ${process.env.CRON_SECRET}`) {
    return res.status(401).json({ error: 'Unauthorized' });
  }

  const now = new Date();
  const estDate = new Date(now.toLocaleString('en-US', { timeZone: 'America/New_York' }));
  const currentDate = estDate.toISOString().split('T')[0];
  const dayOfWeek = estDate.toLocaleDateString('en-US', { weekday: 'long' });

  // Fetch all restaurants
  // Only accounts someone can open: onboarding finished, not deactivated.
  // The tour sample is skipped: its recommendation history is fixed demo
  // data kept current by refresh_sample_dates() in the waste snapshot cron.
  // Paid-up only, same rule as lib/requireActiveSubscription.js: cancelled
  // accounts stop costing a Claude call every night.
  const { data: restaurants, error } = await db
    .from('restaurants')
    .select('id, name')
    .is('deactivated_at', null)
    .not('onboarding_completed_at', 'is', null)
    .in('subscription_status', ['active', 'trialing', 'past_due'])
    .neq('id', SAMPLE_RESTAURANT_ID);

  if (error || !restaurants?.length) {
    console.error('[cron] Failed to fetch restaurants:', error?.message);
    await alert("Tonight's Dish cron", 'Could not load the restaurant list, so no tickets were generated.', [error?.message || 'No restaurants returned']);
    return res.status(500).json({ error: 'Failed to fetch restaurants' });
  }

  console.log(`[cron] Generating recs for ${restaurants.length} restaurants — ${currentDate}`);

  const results = { success: [], skipped: [], short: [], failed: [] };

  for (const restaurant of restaurants) {
    // Skip if already generated today (e.g. a user triggered on-demand earlier)
    const { data: existing } = await db
      .from('ai_recommendations')
      .select('recommendations')
      .eq('restaurant_id', restaurant.id)
      .eq('generated_date', currentDate)
      .single();

    if (existing?.recommendations?.length >= 3) {
      results.skipped.push(restaurant.name);
      continue;
    }

    // Up to three attempts: one bad AI response should not leave a
    // restaurant's staff without tonight's tickets.
    let lastErr = null;
    let ticketCount = 0;
    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        const saved = await generate(restaurant.id, currentDate, dayOfWeek);
        ticketCount = saved.length;
        lastErr = null;
        break;
      } catch (err) {
        lastErr = err;
        console.warn(`[cron] ${restaurant.name} attempt ${attempt}/3 failed:`, err.message);
        if (attempt < 3) await pause(2000 * attempt);
      }
    }
    if (lastErr) {
      results.failed.push({ name: restaurant.name, error: lastErr.message });
      console.error(`[cron] ✗ ${restaurant.name}:`, lastErr.message);
    } else if (ticketCount < 3) {
      results.short.push({ name: restaurant.name, saved: ticketCount });
      console.warn(`[cron] ${restaurant.name} saved ${ticketCount}/3 tickets`);
    } else {
      results.success.push(restaurant.name);
      console.log(`[cron] ✓ ${restaurant.name}`);
    }

    // Small delay between restaurants to avoid hammering the API
    await pause(500);
  }

  console.log(`[cron] Done — ${results.success.length} generated, ${results.skipped.length} skipped, ${results.short.length} short, ${results.failed.length} failed`);
  if (results.failed.length) {
    await alert(
      "Tonight's Dish cron",
      `${results.failed.length} of ${restaurants.length} restaurants could not complete Tonight's Dish generation for ${currentDate} after up to 3 attempts each. Restaurants with successfully saved fallback tickets are not included.`,
      results.failed.map(f => `${f.name}: ${f.error}`)
    );
  }
  return res.status(200).json({ date: currentDate, ...results });
}

export default withJobRun('generate-recommendations', handleGenerateRecommendations);