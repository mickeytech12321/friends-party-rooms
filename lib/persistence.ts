/**
 * Local persistence (solo bests, local match history) + Supabase stats reads.
 * Online match results are written by the Worker into
 * friends_party_matches / friends_party_match_players (party_* fallback
 * until the DB rename migration runs — see lib/db-tables.ts); the
 * profile page reads them from there.
 */

import { getSupabase } from '@/lib/supabase';
import { DB_TABLES, withTableFallback } from '@/lib/db-tables';
import { STORAGE_KEYS, migratedGet, migratedSet, type StorageKeyPair } from '@/lib/storage';
import type { ModeId } from '@/lib/types';

export interface SoloBest {
  mode: ModeId;
  packId: string;
  score: number;
  rounds: number;
  at: number;
}

export interface LocalMatchRecord {
  matchId: string;
  mode: ModeId;
  packId: string;
  finishedAt: number;
  players: Array<{ id: string; displayName: string; score: number; isWinner: boolean }>;
  winnerId: string;
  context: 'solo' | 'local' | 'online-mock';
}

const BESTS_KEY = STORAGE_KEYS.soloBests;
const MATCHES_KEY = STORAGE_KEYS.localMatches;
const NAME_KEY = STORAGE_KEYS.displayName;

function readJson<T>(key: StorageKeyPair, fallback: T): T {
  try {
    const raw = migratedGet(window.localStorage, key);
    return raw ? (JSON.parse(raw) as T) : fallback;
  } catch {
    return fallback;
  }
}

function writeJson(key: StorageKeyPair, value: unknown): void {
  try {
    migratedSet(window.localStorage, key, JSON.stringify(value));
  } catch {
    // storage full/unavailable — non-fatal
  }
}

export function loadSoloBests(): SoloBest[] {
  if (typeof window === 'undefined') return [];
  return readJson<SoloBest[]>(BESTS_KEY, []);
}

export function soloBestFor(mode: ModeId, packId: string): SoloBest | null {
  return loadSoloBests().find((b) => b.mode === mode && b.packId === packId) ?? null;
}

/** Save a solo score; returns true when it is a new personal best. */
export function saveSoloScore(mode: ModeId, packId: string, score: number, rounds: number): boolean {
  const bests = loadSoloBests();
  const existing = bests.find((b) => b.mode === mode && b.packId === packId);
  if (existing && existing.score >= score) return false;
  const next = bests.filter((b) => !(b.mode === mode && b.packId === packId));
  next.push({ mode, packId, score, rounds, at: Date.now() });
  writeJson(BESTS_KEY, next);
  return true;
}

export function saveLocalMatch(record: LocalMatchRecord): void {
  const matches = readJson<LocalMatchRecord[]>(MATCHES_KEY, []);
  matches.unshift(record);
  writeJson(MATCHES_KEY, matches.slice(0, 30));
}

export function loadLocalMatches(): LocalMatchRecord[] {
  if (typeof window === 'undefined') return [];
  return readJson<LocalMatchRecord[]>(MATCHES_KEY, []);
}

export function loadDisplayName(): string {
  if (typeof window === 'undefined') return '';
  try {
    return migratedGet(window.localStorage, NAME_KEY) ?? '';
  } catch {
    return '';
  }
}

export function saveDisplayName(name: string): void {
  try {
    migratedSet(window.localStorage, NAME_KEY, name);
  } catch {
    // ignore
  }
}

export interface OnlineStats {
  games: number;
  wins: number;
  bestScore: number;
  recent: Array<{
    matchId: string;
    mode: string;
    packId: string;
    score: number;
    rank: number;
    isWinner: boolean;
    finishedAt: string | null;
  }>;
}

export async function loadOnlineStats(userId: string): Promise<OnlineStats> {
  const empty: OnlineStats = { games: 0, wins: 0, bestScore: 0, recent: [] };
  const supabase = getSupabase();
  if (!supabase) return empty;
  // The embedded relation name follows the table name, so each attempt
  // selects from its own era's tables and reports which key holds the match.
  const found = await withTableFallback(DB_TABLES.matchPlayers, async (table) => {
    const matchesTable =
      table === DB_TABLES.matchPlayers.current
        ? DB_TABLES.matches.current
        : DB_TABLES.matches.legacy;
    const { data, error } = await supabase
      .from(table)
      .select(`match_id, score, rank, is_winner, ${matchesTable}(mode, pack_id, finished_at)`)
      .eq('player_id', userId)
      .order('match_id', { ascending: false })
      .limit(50);
    if (error || !data || data.length === 0) return null;
    return { rows: data as unknown as Array<Record<string, unknown>>, matchesTable };
  });
  if (!found) return empty;
  const { rows, matchesTable } = found;
  const recent = rows.map((row) => {
    const match = (typeof row[matchesTable] === 'object' && row[matchesTable] !== null
      ? (row[matchesTable] as Record<string, unknown>)
      : {}) as Record<string, unknown>;
    return {
      matchId: String(row.match_id ?? ''),
      mode: String(match.mode ?? ''),
      packId: String(match.pack_id ?? ''),
      score: Number(row.score ?? 0),
      rank: Number(row.rank ?? 0),
      isWinner: row.is_winner === true,
      finishedAt: typeof match.finished_at === 'string' ? match.finished_at : null,
    };
  }).sort((a, b) => String(b.finishedAt ?? '').localeCompare(String(a.finishedAt ?? '')));
  return {
    games: rows.length,
    wins: rows.filter((r) => r.is_winner === true).length,
    bestScore: rows.reduce((max, r) => Math.max(max, Number(r.score ?? 0)), 0),
    recent: recent.slice(0, 10),
  };
}
