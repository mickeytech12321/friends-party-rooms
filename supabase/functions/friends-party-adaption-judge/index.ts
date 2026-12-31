// Friends Party Adaption judge egress.
//
// Adaption's Cloudflare edge returns an empty HTTP 403 to requests made
// directly from Cloudflare Workers, even with a valid key/model and several
// request shapes. This function moves only the Adaption call to Supabase's
// non-Cloudflare egress. It is not a general proxy:
// - callers must present this project's service-role/secret key;
// - the model is fixed to Nemotron SEA LION;
// - prompt sizes, temperature, and output tokens are bounded;
// - the Adaption key lives only in Edge Function secrets.

const ADAPTION_RESPONSES_URL = 'https://api.prod.adaptionlabs.ai/api/v1/responses';
const MODEL = 'nemotron-SEA-LION-v4.8-120b-a12b';

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', 'cache-control': 'no-store' },
  });
}

function timingSafeEqual(a: string, b: string): boolean {
  if (!a || !b || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

function acceptedServiceKeys(): string[] {
  const keys: string[] = [];
  const legacy = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY');
  if (legacy) keys.push(legacy);
  try {
    const parsed = JSON.parse(Deno.env.get('SUPABASE_SECRET_KEYS') || '{}');
    if (parsed && typeof parsed === 'object') {
      for (const value of Object.values(parsed)) {
        if (typeof value === 'string' && value) keys.push(value);
      }
    }
  } catch {
    // Legacy service-role key above is sufficient for the current Worker.
  }
  return keys;
}

const validatedServiceTokens = new Map<string, number>();

async function tokenFingerprint(token: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(token));
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

async function isAuthorized(req: Request): Promise<boolean> {
  const bearer = (req.headers.get('authorization') || '').replace(/^Bearer\s+/i, '').trim();
  const apiKey = (req.headers.get('apikey') || '').trim();
  const presented = [bearer, apiKey].filter(Boolean);
  if (acceptedServiceKeys().some((expected) =>
    presented.some((candidate) => timingSafeEqual(candidate, expected))
  )) return true;

  // The Worker presents the legacy service_role JWT. Edge Function env no
  // longer contains that JWT for comparison, so prove it with Supabase
  // Auth's admin endpoint and cache only a hash for five minutes.
  let claims: Record<string, unknown> = {};
  try {
    claims = JSON.parse(atob(bearer.split('.')[1].replace(/-/g, '+').replace(/_/g, '/')));
  } catch {
    return false;
  }
  const supabaseUrl = Deno.env.get('SUPABASE_URL') || '';
  const projectRef = new URL(supabaseUrl).hostname.split('.')[0];
  if (claims.role !== 'service_role' || claims.ref !== projectRef) return false;

  const fingerprint = await tokenFingerprint(bearer);
  if ((validatedServiceTokens.get(fingerprint) || 0) > Date.now()) return true;

  let publishableKey = apiKey;
  try {
    const parsed = JSON.parse(Deno.env.get('SUPABASE_PUBLISHABLE_KEYS') || '{}');
    if (typeof parsed.default === 'string') publishableKey = parsed.default;
  } catch {
    // The presented publishable apikey is the fallback.
  }
  const check = await fetch(`${supabaseUrl}/auth/v1/admin/users?per_page=1`, {
    headers: { apikey: publishableKey, authorization: `Bearer ${bearer}` },
  }).catch(() => null);
  if (!check?.ok) return false;
  validatedServiceTokens.set(fingerprint, Date.now() + 5 * 60 * 1000);
  return true;
}


Deno.serve(async (req: Request) => {
  if (req.method !== 'POST') return json({ error: 'method_not_allowed' }, 405);
  if (!(await isAuthorized(req))) return json({ error: 'unauthorized' }, 401);

  const adaptionKey = Deno.env.get('ADAPTION_API_KEY')?.trim();
  if (!adaptionKey) return json({ error: 'adaption_key_missing' }, 503);

  let payload: Record<string, unknown>;
  try {
    payload = await req.json();
  } catch {
    return json({ error: 'invalid_json' }, 400);
  }

  const instructions = typeof payload.instructions === 'string' ? payload.instructions : '';
  const input = typeof payload.input === 'string' ? payload.input : '';
  if (!instructions || instructions.length > 12000 || !input || input.length > 4000) {
    return json({ error: 'invalid_prompt' }, 400);
  }

  const requestedTemperature = Number(payload.temperature ?? 0);
  const temperature = Number.isFinite(requestedTemperature)
    ? Math.min(0.2, Math.max(0, requestedTemperature))
    : 0;
  const requestedTokens = Number(payload.max_output_tokens ?? 1200);
  const maxOutputTokens = Number.isFinite(requestedTokens)
    ? Math.min(1200, Math.max(64, Math.trunc(requestedTokens)))
    : 1200;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15000);
  try {
    const upstream = await fetch(ADAPTION_RESPONSES_URL, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json',
        'user-agent': 'FriendsParty/1.0 (+https://friends-party-by-m1ckey.vercel.app)',
        authorization: `Bearer ${adaptionKey}`,
      },
      body: JSON.stringify({
        model: MODEL,
        instructions,
        input,
        temperature,
        max_output_tokens: maxOutputTokens,
        store: false,
      }),
      signal: controller.signal,
    });
    const text = await upstream.text();
    let body: unknown = null;
    try {
      body = JSON.parse(text);
    } catch {
      body = {
        error: {
          message: text.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 240),
          upstream_status: upstream.status,
          server: upstream.headers.get('server') || '',
          cf_ray: upstream.headers.get('cf-ray') || '',
        },
      };
    }
    return json(body, upstream.status);
  } catch (error) {
    const name = error instanceof Error ? error.name : '';
    return json({ error: name === 'AbortError' ? 'adaption_timeout' : 'adaption_unreachable' }, 502);
  } finally {
    clearTimeout(timer);
  }
});
