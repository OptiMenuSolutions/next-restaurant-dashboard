import {
  loadRestaurantTimezone,
  restaurantLocalDate,
} from './restaurantTime';
import { sendCronAlert } from './cronAlert.js';
import { describeInventoryConversionAlerts } from './inventoryConversionReview.js';

export async function inventoryBuild(
  db,
  restaurantId,
  calculate,
  submission = null
) {
  for (let attempt = 0; attempt < 3; attempt++) {
    const { data: token, error: beginError } = await db.rpc(
      'begin_inventory_build',
      { p_restaurant_id: restaurantId }
    );

    if (beginError) throw beginError;

    const throughDate = restaurantLocalDate(
      await loadRestaurantTimezone(db, restaurantId)
    );

    const { rows, conversionIssues, restaurantName } = await calculate(
      db,
      restaurantId,
      throughDate,
      submission
    );

    const args = {
      p_restaurant_id: restaurantId,
      p_token: token,
      p_rows: rows,
      p_submission: submission,
    };

    const { data, error } = conversionIssues
      ? await db.rpc('commit_inventory_build_with_conversion_issues', { ...args, p_issues: conversionIssues })
      : await db.rpc('commit_inventory_build', args);

    if (!error) {
      const result = conversionIssues ? data.inventory : data;
      if (data.alerts?.length) {
        await sendCronAlert(
          'Inventory conversion issues',
          `${restaurantName || 'Unnamed restaurant'} has new conversion issues after its inventory rebuild.`,
          describeInventoryConversionAlerts(data.alerts)
        );
      }
      return submission ? result : result.rows;
    }

    if (error.message?.includes('INVENTORY_BUILD_CHANGED')) {
      continue;
    }

    throw new Error(
      error.message || 'Inventory could not be saved.'
    );
  }

  throw new Error(
    'Inventory changed during submission. Please try again.'
  );
}