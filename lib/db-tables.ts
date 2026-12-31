/**
 * Supabase table names across the party_* -> friends_party_* rename.
 *
 * The DB migration has NOT run yet: production still has party_packs,
 * party_questions, party_matches, party_match_players and the
 * party_is_participant() RLS helper (no client code calls that function;
 * it only appears inside RLS policies, so renaming it is a DB-only step).
 *
 * Every read/write therefore tries the friends_party_* name first and
 * falls back to party_* on error or an empty result. That ordering works
 * before the migration (new name missing -> fallback), during it (new
 * table present but still empty -> fallback), and after it (new name
 * serves everything; the fallback is never reached). Once the migration
 * is verified live, delete the legacy half of each pair.
 */

export interface TablePair {
  /** Post-migration Friends Party table. */
  current: string;
  /** Pre-migration table still live in production today. */
  legacy: string;
}

function pair(name: string): TablePair {
  return { current: `friends_party_${name}`, legacy: `party_${name}` };
}

export const DB_TABLES = {
  packs: pair('packs'),
  questions: pair('questions'),
  matches: pair('matches'),
  matchPlayers: pair('match_players'),
} as const;

/**
 * Run `attempt` against the current table, then the legacy table.
 * `attempt` returns null/undefined (or an empty array) to signal
 * "not here, try the other name"; the first non-empty result wins.
 * Returns null when neither name produced anything.
 */
export async function withTableFallback<T>(
  table: TablePair,
  attempt: (tableName: string) => Promise<T | null | undefined>,
): Promise<T | null> {
  for (const name of [table.current, table.legacy]) {
    try {
      const result = await attempt(name);
      if (result !== null && result !== undefined) {
        if (Array.isArray(result) && result.length === 0) continue;
        return result;
      }
    } catch {
      // Missing table / RLS / network on one name: try the other.
    }
  }
  return null;
}
