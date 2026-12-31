/**
 * Browser-storage keys after the Elso7ab Party -> Friends Party rename.
 *
 * Every key moved from `elso7ab-*` to `friends-party-*`. Reads migrate a
 * legacy value one time (copy to the new key, drop the legacy key) so a
 * returning player keeps their language, display name, solo bests, guest
 * device id and any in-tab guest/active-room state. Writes only ever use
 * the new key and clear the legacy one. Safe to delete the legacy half
 * once the old domain/worker are retired.
 */

export interface StorageKeyPair {
  /** Current Friends Party key. */
  key: string;
  /** Pre-rename Elso7ab key, read once for migration. */
  legacyKey: string;
}

function pair(name: string): StorageKeyPair {
  return { key: `friends-party-${name}`, legacyKey: `elso7ab-${name}` };
}

export const STORAGE_KEYS = {
  lang: pair('lang'),
  soloBests: pair('solo-bests'),
  localMatches: pair('local-matches'),
  displayName: pair('display-name'),
  guestDevice: pair('guest-device'),
  guestSession: pair('guest-session'),
  guestForm: pair('guest-form'),
  activeRoom: pair('active-room'),
  pendingJoin: pair('pending-join'),
  centralRedirected: pair('central-redirected'),
} as const;

type StorageLike = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;

/** Read `pair.key`, migrating a legacy value forward on first read. */
export function migratedGet(storage: StorageLike, pair: StorageKeyPair): string | null {
  const current = storage.getItem(pair.key);
  if (current !== null) return current;
  const legacy = storage.getItem(pair.legacyKey);
  if (legacy === null) return null;
  try {
    storage.setItem(pair.key, legacy);
    storage.removeItem(pair.legacyKey);
  } catch {
    // Migration is best-effort; the legacy value still counts.
  }
  return legacy;
}

/** Write only the new key; a stale legacy copy must not resurrect. */
export function migratedSet(storage: StorageLike, pair: StorageKeyPair, value: string): void {
  storage.setItem(pair.key, value);
  try {
    storage.removeItem(pair.legacyKey);
  } catch {
    // ignore
  }
}

/** Clear both keys so a legacy copy cannot come back on next read. */
export function migratedRemove(storage: StorageLike, pair: StorageKeyPair): void {
  storage.removeItem(pair.key);
  try {
    storage.removeItem(pair.legacyKey);
  } catch {
    // ignore
  }
}
