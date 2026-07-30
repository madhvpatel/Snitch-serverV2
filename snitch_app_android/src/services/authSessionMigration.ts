export type ProtectedAuthSession = { token: string; ownerUserId: string; origin: string };

/**
 * Converts the historical AsyncStorage token only when its separately stored
 * account identity is present. The caller must persist the returned value in
 * protected storage before deleting either legacy key.
 */
export const buildLegacyAuthSession = (
  legacyToken: string | null,
  legacyUserJson: string | null,
  normalizedOrigin: string,
): ProtectedAuthSession | null => {
  if (!legacyToken || !legacyUserJson || !normalizedOrigin) return null;
  try {
    const ownerUserId = JSON.parse(legacyUserJson)?.user_id;
    return typeof ownerUserId === 'string' && ownerUserId
      ? { token: legacyToken, ownerUserId, origin: normalizedOrigin }
      : null;
  } catch {
    return null;
  }
};
