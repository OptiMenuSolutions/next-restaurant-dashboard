import {
  runShift4HistoryBatch,
} from '../../../lib/pos/shift4HistoryWorker.js';

export const config = {
  maxDuration: 300,
};

export default async function handler(req, res) {
  if (req.method !== 'GET') {
    return res.status(405).json({
      error: 'Method not allowed',
    });
  }

  if (
    !process.env.CRON_SECRET ||
    req.headers.authorization !==
      `Bearer ${process.env.CRON_SECRET}`
  ) {
    return res.status(401).json({
      error: 'Unauthorized',
    });
  }

  const { adminDb } = await import(
    '../../../lib/admin/requireAdmin.js'
  );

  try {
    const result = await runShift4HistoryBatch(
      adminDb
    );

    console.info(
      '[shift4-history]',
      result
    );

    return res.status(200).json(result);

  } catch (error) {
    console.error(
      '[shift4-history] Worker failed:',
      error.message
    );

    return res.status(503).json({
      error: 'SHIFT4_HISTORY_WORKER_FAILED',
    });
  }
}