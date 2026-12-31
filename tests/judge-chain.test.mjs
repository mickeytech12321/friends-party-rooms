import test from 'node:test';
import assert from 'node:assert/strict';
import {
  ADAPTION_JUDGE_MODEL,
  ADAPTION_RESPONSES_URL,
  adaptionResponseText,
  judgeCacheKey,
  judgeCategoryChain,
} from '../worker/worker.js';

const verdictJson = JSON.stringify([
  { accept: true, canonical: 'تونس', reason: 'بلد صحيحة' },
  { accept: false, canonical: 'موريتانيا', reason: 'ليست بلدًا بحرف ت' },
]);
const answers = ['بونس', 'موريتانيا'];

function jsonResponse(body, status = 200) {
  return { ok: status >= 200 && status < 300, status, json: async () => body };
}

test('Adaption Nemotron is primary and uses the Responses API shape', async () => {
  let request;
  const fetchImpl = async (url, init) => {
    request = { url, init, body: JSON.parse(init.body) };
    return jsonResponse({
      output: [{ type: 'message', content: [{ type: 'output_text', text: verdictJson }] }],
      usage: { input_tokens: 10, output_tokens: 5 },
    });
  };
  const result = await judgeCategoryChain(
    { ADAPTION_API_KEY: 'test-only-placeholder' },
    '@cf/meta/llama-3.3-70b-instruct-fp8-fast',
    'بلد', 'ت', answers, 8000, fetchImpl,
  );
  assert.equal(result.provider, 'adaption-nemotron');
  assert.equal(result.verdicts[0].canonical, 'تونس');
  assert.equal(request.url, ADAPTION_RESPONSES_URL);
  assert.equal(request.body.model, ADAPTION_JUDGE_MODEL);
  assert.equal(request.body.store, false);
  assert.match(request.init.headers.authorization, /^Bearer /);
});

test('Responses output_text and nested text shapes are both readable', () => {
  assert.equal(adaptionResponseText({ output_text: verdictJson }), verdictJson);
  assert.equal(
    adaptionResponseText({ output: [{ content: [{ type: 'text', text: verdictJson }] }] }),
    verdictJson,
  );
});

test('missing Adaption secret skips silently to Workers AI', async () => {
  let fetchCalls = 0;
  const env = {
    AI: { run: async () => ({ response: verdictJson, usage: {} }) },
  };
  const result = await judgeCategoryChain(
    env, '@cf/meta/llama-3.3-70b-instruct-fp8-fast', 'بلد', 'ت', answers, 8000,
    async () => { fetchCalls++; throw new Error('must not fetch'); },
  );
  assert.equal(result.provider, 'workers-ai');
  assert.equal(fetchCalls, 0);
});

test('Adaption HTTP failure falls back to Workers AI', async () => {
  const env = {
    ADAPTION_API_KEY: 'test-only-placeholder',
    AI: { run: async () => ({ response: verdictJson, usage: {} }) },
  };
  const result = await judgeCategoryChain(
    env, '@cf/meta/llama-3.3-70b-instruct-fp8-fast', 'بلد', 'ت', answers, 8000,
    async () => jsonResponse({ error: { message: 'nope' } }, 500),
  );
  assert.equal(result.provider, 'workers-ai');
  assert.equal(result.attempts[0].provider, 'adaption-nemotron');
});

test('Adaption parse failure falls through Workers AI to Gemini', async () => {
  const env = {
    ADAPTION_API_KEY: 'test-only-placeholder',
    AI: { run: async () => ({ response: 'not json', usage: {} }) },
    GEMINI_API_KEY: 'test-only-placeholder',
  };
  const fetchImpl = async (url) => {
    if (String(url).includes('adaptionlabs')) return jsonResponse({ output_text: 'not json' });
    return jsonResponse({ candidates: [{ content: { parts: [{ text: verdictJson }] } }] });
  };
  const result = await judgeCategoryChain(
    env, '@cf/meta/llama-3.3-70b-instruct-fp8-fast', 'بلد', 'ت', answers, 8000, fetchImpl,
  );
  assert.equal(result.provider, 'gemini-3.1');
  assert.deepEqual(result.attempts.map((a) => a.provider), ['adaption-nemotron', 'workers-ai']);
});

test('canonical-letter guardrail still applies to Nemotron verdicts', async () => {
  const bad = JSON.stringify([{ accept: true, canonical: 'كاتب', reason: 'مهنة' }]);
  const result = await judgeCategoryChain(
    { ADAPTION_API_KEY: 'test-only-placeholder' },
    '@cf/meta/llama-3.3-70b-instruct-fp8-fast', 'مهنة', 'ه', ['هاتب'], 8000,
    async () => jsonResponse({ output_text: bad }),
  );
  assert.equal(result.verdicts[0].accept, false);
});

test('judge cache keys use the v4 Nemotron-era namespace', () => {
  assert.match(judgeCacheKey('بلد', 'ت', 'تونس'), /^v4\|بلد\|ت\|/);
});


test('Workers AI fallback uses a Workers model, not the Adaption model id', async () => {
  let workersModel = '';
  const env = {
    ADAPTION_API_KEY: ' test-key ',
    AI_JUDGE_MODEL: '@cf/meta/llama-3.3-70b-instruct-fp8-fast',
    AI: { run: async (model) => { workersModel = model; return { response: verdictJson, usage: {} }; } },
  };
  const result = await judgeCategoryChain(
    env, ADAPTION_JUDGE_MODEL, 'بلد', 'ت', answers, 8000,
    async () => jsonResponse({ error: { code: 'invalid_api_key', message: 'bad key' } }, 401),
  );
  assert.equal(result.provider, 'workers-ai');
  assert.equal(workersModel, '@cf/meta/llama-3.3-70b-instruct-fp8-fast');
  assert.match(result.attempts[0].error, /http 401 invalid_api_key bad key/);
});
