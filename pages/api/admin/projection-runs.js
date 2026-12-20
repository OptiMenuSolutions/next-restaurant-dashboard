import { adminDb, requireAdmin } from '../../../lib/admin/requireAdmin.js';
import { projectionRPC } from '../../../lib/projections/nightlyWorker.js';
import { sendProjectionJob } from '../../../lib/projections/nightlyQueue.js';

export default async function handler(req, res) {
  const admin = await requireAdmin(req, res);
  if (!admin) return;

  const rid = req.method === 'GET'
    ? req.query.restaurant_id
    : req.body?.restaurant_id;

  if (typeof rid !== 'string' || !/^[0-9a-f-]{36}$/i.test(rid)) {
    return res.status(400).json({ error: 'Restaurant ID required' });
  }

  try {
    if (req.method === 'GET') {
      if (req.query.history === 'true') {
        const { data: imported, error } = await adminDb
          .from('shift4_history_imports')
          .select(`
            id,
            status,
            requested_days,
            requested_at,
            target_from,
            target_until,
            next_business_date,
            verified_nights,
            confirmed_available_from,
            confirmed_at,
            next_attempt_at,
            last_error,
            completed_at,
            partial_approval_reason
          `)
          .eq('restaurant_id', rid)
          .order('requested_at', { ascending: false })
          .limit(1)
          .maybeSingle();

        if (error) {
          throw new Error(error.message);
        }

        const coverage = imported
          ? await projectionRPC(
              adminDb,
              'shift4_history_coverage',
              { p_import_id: imported.id }
            )
          : null;

        return res.status(200).json({
          history_import: imported,
          coverage,
        });
      }

      return res.status(200).json(
        await projectionRPC(
          adminDb,
          'projection_latest',
          { rid }
        )
      );
    }

    if (req.method !== 'POST') {
      return res.status(405).json({ error: 'Method not allowed' });
    }

    if (
      req.body.action === 'history-confirm' ||
      req.body.action === 'history-confirm-partial' ||
      req.body.action === 'history-enable'
    ) {
      const importId = req.body.import_id;

      if (
        typeof importId !== 'string' ||
        !/^[0-9a-f-]{36}$/i.test(importId)
      ) {
        return res.status(400).json({
          error: 'Historical import ID required',
        });
      }

      const args = {
        p_import_id: importId,
        p_restaurant_id: rid,
        p_actor_id: admin.user.id,
      };

      let rpcName;

      if (req.body.action === 'history-confirm-partial') {
        const cursor = req.body.expected_next_business_date;
        const reason = req.body.reason;

        const validDate =
          typeof cursor === 'string' &&
          /^\d{4}-\d{2}-\d{2}$/.test(cursor) &&
          Number.isFinite(Date.parse(cursor)) &&
          new Date(cursor).toISOString().slice(0, 10) === cursor;

        if (!validDate) {
          return res.status(400).json({
            error: 'Expected historical cursor date required',
          });
        }

        if (
          typeof reason !== 'string' ||
          reason.trim().length < 20 ||
          reason.trim().length > 1000
        ) {
          return res.status(400).json({
            error: 'Partial approval reason must contain 20–1000 characters',
          });
        }

        rpcName = 'shift4_history_confirm_partial';

        args.p_expected_next_business_date = cursor;
        args.p_reason = reason.trim();

      } else if (req.body.action === 'history-confirm') {
        rpcName = 'shift4_history_confirm';

      } else {
        rpcName = 'shift4_history_enable_projections';
      }

      const result = await projectionRPC(
        adminDb,
        rpcName,
        args
      );

      return res.status(200).json(result);
    }

    if (req.body.action === 'enable' || req.body.action === 'disable') {
      return res.status(200).json(await projectionRPC(adminDb, 'projection_enable', {
        rid,
        actor: admin.user.id,
        turn_on: req.body.action === 'enable',
        history_from: req.body.first_data_date ?? null,
        deadline: req.body.publish_deadline_minutes ?? null,
      }));
    }

    if (
      req.body.action === 'force' &&
      /^[0-9a-f-]{36}$/i.test(req.body.request_id || '')
    ) {
      const result = await projectionRPC(adminDb, 'projection_force', {
        rid,
        request_id: req.body.request_id,
        actor: admin.user.id,
      });

      await sendProjectionJob(result.job_id);
      return res.status(202).json(result);
    }

    return res.status(400).json({
      error: 'Unknown projection action or missing request ID',
    });
  } catch (e) {
    return res.status(/DEADLINE|CONFLICT/.test(e.code || '') ? 409 : 400).json({
      error: e.code || 'PROJECTION_REQUEST_FAILED',
      message: e.message,
    });
  }
}