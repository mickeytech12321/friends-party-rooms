// Rename dual-compatibility: storage keys, DB table fallback, Worker
// candidate ordering, guest-token salts, Worker CORS/health.
// Local only — no production traffic, no real secrets.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import ts from "typescript";
import worker, {
  FriendsPartyRoom,
  PartyRoom,
  partyTableNames,
  signGuestToken,
  verifyGuestToken,
} from "../worker/worker.js";

const root = new URL("..", import.meta.url).pathname;
const outDir = mkdtempSync(join(tmpdir(), "friends-party-rename-tests-"));

function transpile(rel, outName) {
  const source = readFileSync(join(root, rel), "utf8");
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
  });
  writeFileSync(join(outDir, outName), outputText);
}

transpile("lib/storage.ts", "storage.mjs");
transpile("lib/db-tables.ts", "db-tables.mjs");
transpile("lib/worker-url.ts", "worker-url.mjs");
const storage = await import(join(outDir, "storage.mjs"));
const dbTables = await import(join(outDir, "db-tables.mjs"));
const workerUrl = await import(join(outDir, "worker-url.mjs"));

function fakeStorage(initial = {}) {
  const map = new Map(Object.entries(initial));
  return {
    map,
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => map.set(k, String(v)),
    removeItem: (k) => map.delete(k),
  };
}

describe("storage key migration", () => {
  it("every key moved elso7ab-* -> friends-party-*", () => {
    for (const pair of Object.values(storage.STORAGE_KEYS)) {
      assert.ok(pair.key.startsWith("friends-party-"), pair.key);
      assert.ok(pair.legacyKey.startsWith("elso7ab-"), pair.legacyKey);
      assert.equal(pair.key.replace("friends-party-", ""), pair.legacyKey.replace("elso7ab-", ""));
    }
  });

  it("legacy value migrates once and the legacy key is dropped", () => {
    const store = fakeStorage({ "elso7ab-lang": "en" });
    assert.equal(storage.migratedGet(store, storage.STORAGE_KEYS.lang), "en");
    assert.equal(store.map.get("friends-party-lang"), "en");
    assert.equal(store.map.has("elso7ab-lang"), false);
  });

  it("new value wins over a stale legacy copy; writes clear legacy", () => {
    const store = fakeStorage({
      "friends-party-display-name": "New",
      "elso7ab-display-name": "Old",
    });
    assert.equal(storage.migratedGet(store, storage.STORAGE_KEYS.displayName), "New");
    storage.migratedSet(store, storage.STORAGE_KEYS.displayName, "Newer");
    assert.equal(store.map.get("friends-party-display-name"), "Newer");
    assert.equal(store.map.has("elso7ab-display-name"), false);
    storage.migratedRemove(store, storage.STORAGE_KEYS.displayName);
    assert.equal(storage.migratedGet(store, storage.STORAGE_KEYS.displayName), null);
  });
});

describe("DB table fallback", () => {
  it("pairs are friends_party_* first, party_* legacy", () => {
    assert.deepEqual(dbTables.DB_TABLES.packs, {
      current: "friends_party_packs",
      legacy: "party_packs",
    });
    assert.deepEqual(partyTableNames("matches"), [
      "friends_party_matches",
      "party_matches",
    ]);
  });

  it("pre-migration: missing new table falls back to party_*", async () => {
    const seen = [];
    const rows = await dbTables.withTableFallback(dbTables.DB_TABLES.packs, async (t) => {
      seen.push(t);
      return t === "party_packs" ? [{ id: "a" }] : null;
    });
    assert.deepEqual(seen, ["friends_party_packs", "party_packs"]);
    assert.deepEqual(rows, [{ id: "a" }]);
  });

  it("post-migration: new table serves, legacy never queried", async () => {
    const seen = [];
    const rows = await dbTables.withTableFallback(dbTables.DB_TABLES.questions, async (t) => {
      seen.push(t);
      return [{ id: "q" }];
    });
    assert.deepEqual(seen, ["friends_party_questions"]);
    assert.deepEqual(rows, [{ id: "q" }]);
  });

  it("empty new table (created, not backfilled) still falls back", async () => {
    const rows = await dbTables.withTableFallback(dbTables.DB_TABLES.matches, async (t) =>
      t === "friends_party_matches" ? [] : [{ id: "m" }],
    );
    assert.deepEqual(rows, [{ id: "m" }]);
  });

  it("errors on both names return null, not a throw", async () => {
    const rows = await dbTables.withTableFallback(dbTables.DB_TABLES.matchPlayers, async () => {
      throw new Error("missing");
    });
    assert.equal(rows, null);
  });
});

describe("worker candidate ordering", () => {
  it("legacy only (today): single candidate, unchanged behaviour", () => {
    assert.deepEqual(
      workerUrl.workerCandidates(undefined, "https://elso7ab-rooms.by-m1ckey.workers.dev/"),
      ["https://elso7ab-rooms.by-m1ckey.workers.dev"],
    );
  });

  it("both set: new Worker primary, legacy fallback, deduped", () => {
    assert.deepEqual(
      workerUrl.workerCandidates(
        "https://friends-party-rooms.by-m1ckey.workers.dev",
        "https://elso7ab-rooms.by-m1ckey.workers.dev",
      ),
      [
        "https://friends-party-rooms.by-m1ckey.workers.dev",
        "https://elso7ab-rooms.by-m1ckey.workers.dev",
      ],
    );
    assert.deepEqual(workerUrl.workerCandidates("https://x.dev", "https://x.dev/"), [
      "https://x.dev",
    ]);
    assert.deepEqual(workerUrl.workerCandidates("", ""), []);
  });
});

describe("guest token salts", () => {
  const env = { SUPABASE_SERVICE_KEY: "test-service-key" };

  it("new tokens sign with the friends-party salt and verify", async () => {
    const token = await signGuestToken(env, {
      typ: "guest",
      room: "ABC234",
      exp: Date.now() + 60_000,
    });
    const claims = await verifyGuestToken(env, token, "guest");
    assert.equal(claims.room, "ABC234");
  });

  it("legacy elso7ab-salt tokens still verify", async () => {
    // Mint a token exactly the old way: HMAC key from the legacy salt.
    const digest = await crypto.subtle.digest(
      "SHA-256",
      new TextEncoder().encode(`elso7ab-guest-v1:${env.SUPABASE_SERVICE_KEY}`),
    );
    const key = await crypto.subtle.importKey(
      "raw", digest, { name: "HMAC", hash: "SHA-256" }, false, ["sign"],
    );
    const b64 = (bytes) => Buffer.from(bytes).toString("base64url");
    const head = b64(new TextEncoder().encode(JSON.stringify({ alg: "HS256", typ: "JWT" })));
    const body = b64(new TextEncoder().encode(JSON.stringify({
      typ: "invite", room: "ABC234", jti: "legacy-jti",
    })));
    const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`${head}.${body}`));
    const legacyToken = `${head}.${body}.${b64(new Uint8Array(sig))}`;
    const claims = await verifyGuestToken(env, legacyToken, "invite");
    assert.equal(claims.jti, "legacy-jti");
  });

  it("tampered tokens are rejected under both salts", async () => {
    const token = await signGuestToken(env, {
      typ: "guest", room: "ABC234", exp: Date.now() + 60_000,
    });
    const [head, body] = token.split(".");
    await assert.rejects(verifyGuestToken(env, `${head}.${body}.AAAA`, "guest"));
  });
});

describe("worker front door", () => {
  it("FriendsPartyRoom is the same room implementation", () => {
    assert.ok(FriendsPartyRoom.prototype instanceof PartyRoom);
  });

  it("health reports the deployed service name", async () => {
    const res = await worker.fetch(
      new Request("https://friends-party-rooms.by-m1ckey.workers.dev/health"),
      { WORKER_SERVICE_NAME: "friends-party-rooms" },
    );
    assert.deepEqual(await res.json(), {
      ok: true,
      service: "friends-party-rooms",
      protocolVersion: 1,
    });
  });

  it("CORS allows new + legacy production origins, rejects others", async () => {
    for (const origin of [
      "https://friends-party-by-m1ckey.vercel.app",
      "https://elso7ab-party-by-m1ckey.vercel.app",
      "https://friends-party-by-m1ckey-git-main-mickeytech12321s-projects.vercel.app",
    ]) {
      const res = await worker.fetch(
        new Request("https://x/health", { headers: { Origin: origin } }),
        {},
      );
      assert.equal(res.headers.get("Access-Control-Allow-Origin"), origin, origin);
    }
    const evil = await worker.fetch(
      new Request("https://x/health", { headers: { Origin: "https://evil.example" } }),
      {},
    );
    assert.equal(evil.headers.get("Access-Control-Allow-Origin"), null);
  });
});
