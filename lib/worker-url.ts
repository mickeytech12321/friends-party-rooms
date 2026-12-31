/**
 * Realtime Worker selection across the elso7ab-rooms -> friends-party-rooms
 * rename.
 *
 * The two Workers have separate Durable Object namespaces, so a room lives
 * on exactly ONE of them: every request for a room code must stick to the
 * Worker that created/found that room, or joins land on an empty namespace
 * and fail with ROOM_NOT_FOUND.
 *
 * Configuration:
 * - NEXT_PUBLIC_FRIENDS_PARTY_WORKER_URL: the new Worker. Set this ONLY
 *   after friends-party-rooms has all its secrets and a full room proof;
 *   until then it stays unset and the old Worker remains primary.
 * - NEXT_PUBLIC_PARTY_WORKER_URL: the legacy Worker (elso7ab-rooms).
 *   Keep it set as the fallback while rooms created on it may still be
 *   live, then remove it.
 *
 * With only the legacy var set (today) behaviour is unchanged: one
 * candidate, no probing. With both set, new rooms are created on the new
 * Worker, and existing-room lookups probe the new Worker first, then fall
 * back to the legacy one and remember the answer per room code for the
 * tab session.
 */

function clean(value: string | undefined): string {
  return (value ?? '').trim().replace(/\/+$/, '');
}

export function workerCandidates(
  friendsPartyUrl: string | undefined,
  legacyUrl: string | undefined,
): string[] {
  const candidates = [clean(friendsPartyUrl), clean(legacyUrl)].filter(
    (url) => url.length > 0,
  );
  return [...new Set(candidates)];
}

export const WORKER_URLS = workerCandidates(
  process.env.NEXT_PUBLIC_FRIENDS_PARTY_WORKER_URL,
  process.env.NEXT_PUBLIC_PARTY_WORKER_URL,
);

/** Primary Worker: new rooms are created here. '' = mock/demo mode. */
export const PARTY_WORKER_URL = WORKER_URLS[0] ?? '';
export const isWorkerConfigured = PARTY_WORKER_URL.length > 0;

const roomWorkerMemory = new Map<string, string>();

function roomWorkerStorageKey(code: string): string {
  return `friends-party-worker-for-${code}`;
}

/** Remember which Worker owns a room (tab session + memory). */
export function rememberRoomWorker(code: string, workerUrl: string): void {
  if (!code || !workerUrl) return;
  roomWorkerMemory.set(code, workerUrl);
  try {
    window.sessionStorage.setItem(roomWorkerStorageKey(code), workerUrl);
  } catch {
    // memory copy still applies for this page load
  }
}

export function knownRoomWorker(code: string): string | null {
  const remembered = roomWorkerMemory.get(code);
  if (remembered && WORKER_URLS.includes(remembered)) return remembered;
  try {
    const stored = window.sessionStorage.getItem(roomWorkerStorageKey(code));
    if (stored && WORKER_URLS.includes(stored)) {
      roomWorkerMemory.set(code, stored);
      return stored;
    }
  } catch {
    // storage unavailable
  }
  return null;
}

/**
 * Resolve the Worker that owns `code`. A remembered answer wins; with a
 * single candidate there is nothing to probe. Otherwise each candidate is
 * asked for the room (public info endpoint) in order and the first that
 * knows the room wins and is remembered. If none knows it, the primary
 * is returned so the caller's normal not-found error surfaces from there.
 */
export async function resolveRoomWorker(
  code: string,
  probe: (workerUrl: string, code: string) => Promise<boolean> = defaultProbe,
): Promise<string> {
  const known = knownRoomWorker(code);
  if (known) return known;
  if (WORKER_URLS.length <= 1) return PARTY_WORKER_URL;
  for (const candidate of WORKER_URLS) {
    try {
      if (await probe(candidate, code)) {
        rememberRoomWorker(code, candidate);
        return candidate;
      }
    } catch {
      // Unreachable candidate: keep probing the rest.
    }
  }
  return PARTY_WORKER_URL;
}

async function defaultProbe(workerUrl: string, code: string): Promise<boolean> {
  const res = await fetch(`${workerUrl}/rooms/${encodeURIComponent(code)}`);
  return res.ok;
}
