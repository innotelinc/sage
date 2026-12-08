/**
 * What to do with an in-app purchase's en-US localization.
 *
 * Kept apart from the App Store Connect script so it can be tested without a key or a
 * network. The row existing is not the same as the row being right: the trial's stored
 * description read "A 15-minute study session." while PLANS said "A five-minute trial
 * session, once per person.", and for a while nothing compared the two.
 */

/**
 * @param {Array<{id: string, attributes?: object}>} rows  Apple's localization list
 * @param {{name: string, description: string}} plan       the copy that should be there
 * @returns {{action: 'keep'|'patch'|'create', [key: string]: unknown}}
 */
export function localizationPlan(rows, plan) {
  const found = (rows || []).find(
    (item) => String(item.attributes?.locale || '').toLowerCase() === 'en-us'
  );
  if (!found) return { action: 'create' };
  const storedName = String(found.attributes?.name ?? '');
  const storedDescription = String(found.attributes?.description ?? '');
  const nameChanged = storedName !== plan.name;
  const descriptionChanged = storedDescription !== plan.description;
  if (!nameChanged && !descriptionChanged) {
    return { action: 'keep', id: found.id, storedName, storedDescription };
  }
  return {
    action: 'patch',
    id: found.id,
    name: plan.name,
    description: plan.description,
    storedName,
    storedDescription,
    nameChanged,
    descriptionChanged,
  };
}
