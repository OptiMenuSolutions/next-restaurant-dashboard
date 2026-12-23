import { withAdminAuth } from '../../../lib/admin/withAdminAuth';
import { adminDb } from '../../../lib/admin/requireAdmin';

const UUID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const FILE_PATH =
  /^[0-9a-f-]{36}\/[0-9a-f-]{36}\.(pdf|jpg|png|webp|txt|csv|xlsx|xlsm)$/i;

const EXPIRATION_SECONDS = 600;

export default withAdminAuth(async function handler(req, res) {
  res.setHeader('Cache-Control', 'private, no-store');

  if (req.method !== 'GET') {
    res.setHeader('Allow', 'GET');
    return res.status(405).json({
      error: 'Method not allowed',
    });
  }

  const { restaurant_id, path } = req.query;

  if (
    typeof restaurant_id !== 'string' ||
    !UUID.test(restaurant_id) ||
    typeof path !== 'string' ||
    !FILE_PATH.test(path) ||
    !path.startsWith(`${restaurant_id}/`)
  ) {
    return res.status(400).json({
      error: 'Invalid recipe document request.',
    });
  }

  try {
    // Only allow documents registered in this restaurant's workspace.
    const { data: workspace, error: workspaceError } = await adminDb
      .from('recipe_workspaces')
      .select('state')
      .eq('restaurant_id', restaurant_id)
      .maybeSingle();

    if (workspaceError) throw workspaceError;

    const imports = workspace?.state?.imports;

    const document = Array.isArray(imports)
      ? imports.find(file => file?.path === path)
      : null;

    if (!document) {
      return res.status(404).json({
        error: 'Recipe document not found.',
      });
    }

    const { data, error } = await adminDb.storage
      .from('recipe-books')
      .createSignedUrl(document.path, EXPIRATION_SECONDS);

    if (error) throw error;

    if (!data?.signedUrl) {
      throw new Error('Could not generate document URL.');
    }

    return res.status(200).json({
      url: data.signedUrl,
      name: document.name,
      expires_in: EXPIRATION_SECONDS,
    });
  } catch (error) {
    console.error(
      '[recipe-document]',
      error.code || 'DOCUMENT_READ_FAILED'
    );

    return res.status(500).json({
      error: 'Could not open the original recipe document.',
    });
  }
});