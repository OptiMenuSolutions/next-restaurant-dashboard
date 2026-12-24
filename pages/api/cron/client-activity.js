// pages/api/cron/client-activity.js
// Runs every minute and emails Nick anything new a client has done.
// If it cannot run, it sends one alert an hour rather than one a minute.

import { sendClientActivity } from '../../../lib/admin/clientActivity';
import { sendCronAlert } from '../../../lib/cronAlert';

export default async function handler(req, res) {
  if (req.headers.authorization !== `Bearer ${process.env.CRON_SECRET}`) {
    return res.status(401).json({ error: 'Unauthorized' });
  }

  let result;
  let problem = null;
  try {
    result = await sendClientActivity();
    if (result.failed.length) problem = result.failed.map((f) => `${f.key}: ${f.error}`);
  } catch (err) {
    console.error('[cron:client-activity]', err);
    problem = [err.message];
  }

  if (problem && new Date().getUTCMinutes() === 0) {
    await sendCronAlert('Client activity emails', 'Some emails about client activity could not be sent.', problem);
  }
  return res.status(result ? 200 : 500).json(result || { error: problem[0] });
}