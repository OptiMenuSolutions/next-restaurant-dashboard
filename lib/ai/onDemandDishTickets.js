export async function loadOnDemandDishTickets(db, { restaurantId, day, authorize, generate }) {
  const { data: cached, error: cacheError } = await db.from('ai_recommendations')
    .select('recommendations').eq('restaurant_id', restaurantId).eq('generated_date', day).maybeSingle();
  if (cacheError) throw cacheError;

  const ok = (recommendations, cached, extra = {}) => ({
    status: 200, body: { recommendations, cached, date: day, ...extra },
  });

  if (cached?.recommendations?.length) return ok(cached.recommendations, true);

  const subscription = await authorize();
  if (subscription.error) {
    return { status: subscription.status, body: { recommendations: [], error: subscription.error } };
  }

  const { data: claim, error } = await db.rpc('claim_on_demand_dish_generation', { target: restaurantId, day });
  if (error) throw error;
  if (typeof claim?.allowed !== 'boolean' || !Array.isArray(claim.recommendations)) {
    throw new Error('On-demand dish generation could not be confirmed');
  }

  if (claim.recommendations.length) return ok(claim.recommendations, true);
  if (!claim.allowed) return ok([], false, { throttled: true });

  return ok(await generate(), false);
}