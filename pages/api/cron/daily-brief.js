// pages/api/cron/daily-brief.js
// Emails Nick the daily brief at 10 PM Eastern. Vercel schedules in UTC, so it
// runs at both 2:00 and 3:00 UTC and only the one that is 10 PM Eastern sends.

import { sendDailyBrief } from '../../../lib/admin/dailyBrief';
import { etHour } from '../../../lib/admin/requireAdmin';
import { sendCronAlert } from '../../../lib/cronAlert';

export default async function handler(req, res) {
  if (req.headers.authorization !== `Bearer ${process.env.CRON_SECRET}`) {
    return res.status(401).json({ error: 'Unauthorized' });
  }
  if (etHour() !== 22) return res.status(200).json({ skipped: 'Not 10 PM Eastern' });

  try {
    return res.status(200).json(await sendDailyBrief());
  } catch (err) {
    console.error('[cron:daily-brief]', err);
    await sendCronAlert('Daily brief', 'The nightly brief could not be sent.', [err.message]);
    return res.status(500).json({ error: err.message });
  }
}