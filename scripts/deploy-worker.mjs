// Deploys worker/worker.js via the Cloudflare connector.
//   node scripts/deploy-worker.mjs                      -> elso7ab-rooms (legacy, PartyRoom)
//   node scripts/deploy-worker.mjs friends-party-rooms  -> friends-party-rooms (new, FriendsPartyRoom)
// Both run the same dual-compat code; namespaces are separate, so rooms
// never move between them. Fetches the Supabase service key via the
// Management API helper at runtime and sets it as the SUPABASE_SERVICE_KEY
// secret; the key is never printed or written to disk. The other secrets
// (ADAPTION_API_KEY, GEMINI_API_KEY, TURNSTILE_SECRET_KEY) are dashboard-
// only: keep_bindings preserves them on redeploy, and a brand-new Worker
// needs Mickey to add them by name in the Cloudflare dashboard.
import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { homedir } from 'node:os';

const REF = 'tggilftggqetcxiadxwd';
const SUPABASE_URL = `https://${REF}.supabase.co`;
const API_PY = `${homedir()}/workspace/custom-connectors/custom.supabase/bin/api.py`;

function fetchSupabaseKeys() {
  const out = execFileSync('python3', [API_PY, 'request', '--method', 'GET', '--path', `/v1/projects/${REF}/api-keys`], { encoding: 'utf8' });
  const parsed = JSON.parse(out);
  const keys = parsed.result || parsed;
  const list = Array.isArray(keys) ? keys : [];
  const usable = list.filter((k) => k && k.api_key && !String(k.api_key).includes('•') && !String(k.api_key).includes('*'));
  const service =
    usable.find((k) => k.name === 'service_role') ||
    usable.find((k) => k.type === 'secret') ||
    usable.find((k) => k.name === 'secret');
  // Edge Functions now inject the new sb_secret key (41 chars), not the
  // legacy service_role JWT, so the Adaption proxy authenticates with it.
  const secret =
    usable.find((k) => k.type === 'secret' && k.name === 'default') ||
    usable.find((k) => k.type === 'secret') ||
    service;
  const publishable =
    usable.find((k) => k.type === 'publishable' && k.name === 'default') ||
    usable.find((k) => k.name === 'anon');
  if (!service || !secret || !publishable) throw new Error(`no usable service key among: ${list.map((k) => `${k.name}/${k.type}`).join(', ')}`);
  console.log(`service key source: name=${service.name} type=${service.type} len=${service.api_key.length}; proxy secret source: name=${secret.name} type=${secret.type} len=${secret.api_key.length}; publishable len=${publishable.api_key.length} (values hidden)`);
  return { serviceKey: service.api_key, secretKey: secret.api_key, publishableKey: publishable.api_key };
}

function cfExecute(code) {
  const args = JSON.stringify({ code });
  const out = execFileSync('/opt/hatch/bin/cloudflare', ['execute', '--arguments-json', args], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  const parsed = JSON.parse(out);
  const text = parsed.content?.[0]?.text ?? out;
  return text;
}

const WORKER_NAME = process.argv[2] || 'elso7ab-rooms';
if (!['elso7ab-rooms', 'friends-party-rooms'].includes(WORKER_NAME)) {
  throw new Error(`unknown worker ${WORKER_NAME} (expected elso7ab-rooms or friends-party-rooms)`);
}
const DO_CLASS = WORKER_NAME === 'friends-party-rooms' ? 'FriendsPartyRoom' : 'PartyRoom';
console.log(`deploying ${WORKER_NAME} (DO class ${DO_CLASS})`);

const { serviceKey, secretKey, publishableKey } = fetchSupabaseKeys();
const workerSource = readFileSync(new URL('../worker/worker.js', import.meta.url), 'utf8');

const metadata = {
  main_module: 'worker.js',
  compatibility_date: '2025-06-01',
  // Preserve dashboard-set secrets (ADAPTION_API_KEY, GEMINI_API_KEY,
  // Turnstile, guest-token secrets) across deploys; explicit bindings win.
  keep_bindings: ['secret_text'],
  bindings: [
    { type: 'durable_object_namespace', name: 'PARTY_ROOM', class_name: DO_CLASS },
    { type: 'ai', name: 'AI' },
    // Shared AI-judge verdict cache (all rooms, both Workers). KV title: friends-party-judge-cache.
    { type: 'kv_namespace', name: 'JUDGE_CACHE', namespace_id: '57d6cab1663041ffa1db77975b8db710' },
    { type: 'plain_text', name: 'AI_JUDGE_MODEL', text: process.env.AI_JUDGE_MODEL || '@cf/meta/llama-3.3-70b-instruct-fp8-fast' },
    { type: 'plain_text', name: 'SUPABASE_URL', text: SUPABASE_URL },
    { type: 'plain_text', name: 'WORKER_SERVICE_NAME', text: WORKER_NAME },
    { type: 'plain_text', name: 'ADAPTION_DIAGNOSTIC_VARIANTS', text: process.env.ADAPTION_DIAGNOSTIC_VARIANTS || '0' },
    { type: 'plain_text', name: 'ADAPTION_PROXY_URL', text: process.env.ADAPTION_PROXY_URL || `https://${REF}.supabase.co/functions/v1/friends-party-adaption-judge` },
    { type: 'secret_text', name: 'SUPABASE_SERVICE_KEY', text: serviceKey },
    { type: 'secret_text', name: 'SUPABASE_PUBLISHABLE_KEY', text: publishableKey },
  ],
  migrations: { tag: 'v1', new_sqlite_classes: [DO_CLASS] },
};

const code = `async () => {
  const source = ${JSON.stringify(workerSource)};
  const metadata = ${JSON.stringify(metadata)};
  async function upload(meta) {
    const form = new FormData();
    form.append("metadata", new Blob([JSON.stringify(meta)], { type: "application/json" }));
    form.append("worker.js", new Blob([source], { type: "application/javascript+module" }), "worker.js");
    return cloudflare.request({ method: "PUT", path: \`/accounts/\${accountId}/workers/scripts/${WORKER_NAME}\`, body: form });
  }
  let up;
  try {
    up = await upload(metadata);
  } catch (e) {
    // Redeploy after v1 migration landed: retry without migrations.
    if (!String(e.message).toLowerCase().includes("migration")) throw e;
    const { migrations, ...rest } = metadata;
    up = await upload(rest);
  }
  const sub = await cloudflare.request({ method: "POST", path: \`/accounts/\${accountId}/workers/scripts/${WORKER_NAME}/subdomain\`, body: { enabled: true } });
  const dom = await cloudflare.request({ method: "GET", path: \`/accounts/\${accountId}/workers/subdomain\` });
  return { worker: ${JSON.stringify(WORKER_NAME)}, uploaded: up.success, scriptId: up.result?.id, subdomainEnabled: sub.success, subdomain: dom.result?.subdomain };
}`;

const result = cfExecute(code);
console.log(result);
