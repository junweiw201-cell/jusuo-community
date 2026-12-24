// SPDX-License-Identifier: MPL-2.0
/**
 * Strict stable-ID / explicit-map reference auditor for migrating plan configs.
 * Never auto-binds rooms, devices, pins, or furniture by display name.
 */

export function auditLegacyPlanReferences(legacy, current, explicitRoomMap = {}) {
  const issues = [];
  const curRoomIds = new Set((current.regions ?? []).map((r) => r.id));
  const curDevIds = new Set((current.cards ?? []).map((c) => c.id));
  const curEntityIds = new Set((current.cards ?? []).map((c) => c.entityId));
  const curNames = new Set((current.cards ?? []).map((c) => c.name));

  let matchedRooms = 0;
  for (const r of legacy.regions ?? []) {
    const mapped = explicitRoomMap[r.id] ?? r.id;
    if (curRoomIds.has(mapped)) {
      matchedRooms++;
    } else {
      issues.push({
        category: 'room',
        refId: r.id,
        kind: 'missing_target',
        detail: `Legacy room id "${r.id}" has no explicit mapping; auto-binding by name is disabled.`,
        requiresManualConfirm: true,
      });
    }
  }

  let matchedDevices = 0;
  const matchedCardIds = new Set();
  for (const c of legacy.cards ?? []) {
    if (curDevIds.has(c.id) || curEntityIds.has(c.entityId)) {
      matchedDevices++;
      matchedCardIds.add(c.id);
    } else {
      const sameName = curNames.has(c.name);
      issues.push({
        category: 'device',
        refId: `${c.id} (${c.entityId})`,
        kind: sameName ? 'name_collision_no_auto_bind' : 'missing_target',
        detail: sameName
          ? `Legacy entity "${c.entityId}" shares display name "${c.name}" but IDs do not match; manual confirmation required.`
          : `Legacy entity "${c.entityId}" has no stable ID match; manual confirmation required.`,
        requiresManualConfirm: true,
      });
    }
  }

  let matchedPins = 0;
  for (const p of legacy.pins ?? []) {
    if (matchedCardIds.has(p.cardId) || curDevIds.has(p.cardId)) {
      matchedPins++;
    } else {
      issues.push({
        category: 'pin',
        refId: p.cardId,
        kind: 'missing_target',
        detail: `Legacy pin references unmapped cardId "${p.cardId}".`,
        requiresManualConfirm: true,
      });
    }
  }

  const unmappedFurniture = Math.max(0, Number(legacy.furnitureCount ?? 0));
  if (unmappedFurniture > 0) {
    issues.push({
      category: 'furniture',
      refId: `scene.furniture (${unmappedFurniture})`,
      kind: 'unmapped_furniture',
      detail: `${unmappedFurniture} legacy furniture item(s) lack stable objectId and require manual review.`,
      requiresManualConfirm: true,
    });
  }

  return {
    autoBindByNameDisabled: true,
    matchedRooms,
    totalRooms: (legacy.regions ?? []).length,
    matchedDevices,
    totalDevices: (legacy.cards ?? []).length,
    matchedPins,
    totalPins: (legacy.pins ?? []).length,
    unmappedFurniture,
    issues,
    manualReviewRequired: issues.length > 0,
  };
}
