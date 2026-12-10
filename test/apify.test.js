import test from 'node:test';
import assert from 'node:assert/strict';
import { buildActorInput, chunkActorTargets, runActor, runActorBatches } from '../src/apify.js';

const targets = [{ url: 'https://example.com/1' }, { url: 'https://example.com/2' }];

test('builds Instagram comment actor input', () => {
  const input = buildActorInput('instagram', {}, targets);
  assert.deepEqual(input.directUrls, targets.map((target) => target.url));
  assert.equal(input.resultsLimit, 10);
});

test('builds YouTube comment actor input', () => {
  const input = buildActorInput('youtube', {}, targets);
  assert.deepEqual(input.startUrls, targets.map((target) => ({ url: target.url })));
  assert.equal(input.sortCommentsBy, 'NEWEST_FIRST');
  assert.equal(input.oldestCommentDate, '7 days');
});

test('builds TikTok comment actor input', () => {
  const input = buildActorInput('tiktok', {}, targets);
  assert.deepEqual(input.postURLs, targets.map((target) => target.url));
  assert.equal(input.maxRepliesPerComment, 0);
});

test('builds deep scan actor input with higher comment limits', () => {
  const instagram = buildActorInput('instagram', { resultsLimit: 30 }, targets, { deepScan: true, commentLimit: 100 });
  const youtube = buildActorInput('youtube', { maxComments: 50 }, targets, { deepScan: true, commentLimit: 100 });
  const tiktok = buildActorInput('tiktok', { commentsPerPost: 50 }, targets, { deepScan: true, commentLimit: 100 });
  assert.equal(instagram.resultsLimit, 100);
  assert.equal(instagram.includeNestedComments, true);
  assert.equal(youtube.maxComments, 100);
  assert.equal(youtube.oldestCommentDate, '14 days');
  assert.equal(tiktok.commentsPerPost, 100);
  assert.equal(tiktok.maxRepliesPerComment, 15);
});

test('builds Twitter replies actor input', () => {
  const input = buildActorInput('twitter', {}, targets);
  assert.deepEqual(input.startUrls, targets.map((target) => target.url));
  assert.equal(input.useSearch, false);
  assert.equal(input.maxItems, 60);
});

test('TikTok targets are split into bounded batches while other platforms remain single-run', () => {
  const many = Array.from({ length: 123 }, (_, i) => ({ url: `https://tiktok.test/${i}` }));
  assert.deepEqual(chunkActorTargets('tiktok', many, { tiktokBatchSize: 50 }).map((batch) => batch.length), [50, 50, 23]);
  assert.deepEqual(chunkActorTargets('instagram', many, { tiktokBatchSize: 50 }).map((batch) => batch.length), [123]);
});

test('TikTok batch failure is isolated and successful batches are preserved', async () => {
  const many = Array.from({ length: 5 }, (_, i) => ({ url: `https://tiktok.test/${i}` }));
  let calls = 0;
  const runner = async (config, platform, batch) => {
    calls += 1;
    if (calls === 2) throw new Error('batch timeout');
    return batch.map((target) => ({ url: target.url }));
  };
  const result = await runActorBatches(
    { tiktokBatchSize: 2 }, 'tiktok', many, async () => {}, {}, runner,
  );
  assert.equal(result.totalBatches, 3);
  assert.deepEqual(result.successes.map((success) => success.targets.length), [2, 1]);
  assert.deepEqual(result.failures.map((failure) => failure.targets.length), [2]);
  assert.match(result.failures[0].error, /batch timeout/);
});

test('timed-out Apify run is aborted so it cannot keep consuming budget', async () => {
  const requested = [];
  const fetchImpl = async (url, options = {}) => {
    requested.push({ url: String(url), method: options.method || 'GET' });
    if (String(url).includes('/acts/')) {
      return { ok: true, text: async () => JSON.stringify({ data: { id: 'run-1', status: 'RUNNING', defaultDatasetId: 'ds-1' } }) };
    }
    if (String(url).includes('/abort')) return { ok: true, text: async () => '{}' };
    throw new Error(`unexpected request ${url}`);
  };
  await assert.rejects(
    () => runActor({
      actors: { tiktok: { id: 'actor', input: {} } }, apifyApiToken: 'secret',
      runTimeoutMs: 0, pollIntervalMs: 0,
    }, 'tiktok', targets, fetchImpl),
    /timed out/,
  );
  assert.equal(requested.some((request) => request.url.includes('/actor-runs/run-1/abort') && request.method === 'POST'), true);
});

// 12-03: 평소 수집에 답글 포함(true)을 켠 뒤 인스타 대상당 댓글이 거의 0으로 급감 → 평소는 false, 답글은 깊은 스캔에서만.
test('Instagram regular scan keeps includeNestedComments false (replies come from deep scans)', () => {
  const regular = buildActorInput('instagram', {}, targets);
  assert.equal(regular.includeNestedComments, false);
  const deep = buildActorInput('instagram', {}, targets, { deepScan: true, commentLimit: 100 });
  assert.equal(deep.includeNestedComments, true);
});

// 12-09: 인스타 수집이 상태 확인 요청 1번이 끊겨('fetch failed') 3회 연속 통째로 실패했다.
test('runActor retries a dropped status poll / dataset read instead of throwing away the paid run', async () => {
  let polls = 0;
  let datasetReads = 0;
  const posts = [];
  const fetchImpl = async (url, options = {}) => {
    const u = String(url);
    if (u.includes('/acts/')) {
      posts.push(u);
      return { ok: true, text: async () => JSON.stringify({ data: { id: 'run-1', status: 'RUNNING', defaultDatasetId: 'ds-1' } }) };
    }
    if (u.includes('/actor-runs/run-1')) {
      polls += 1;
      if (polls === 1) throw new TypeError('fetch failed');
      if (polls === 2) return { ok: false, status: 502, text: async () => 'bad gateway' };
      return { ok: true, text: async () => JSON.stringify({ data: { status: 'SUCCEEDED' } }) };
    }
    if (u.includes('/datasets/ds-1/items')) {
      datasetReads += 1;
      if (datasetReads === 1) throw new TypeError('fetch failed');
      return { ok: true, text: async () => JSON.stringify([{ id: 'c1' }]) };
    }
    throw new Error(`unexpected request ${u} ${options.method || 'GET'}`);
  };
  const items = await runActor({
    actors: { instagram: { id: 'actor', input: {} } }, apifyApiToken: 'secret',
    runTimeoutMs: 60_000, pollIntervalMs: 0,
  }, 'instagram', targets, fetchImpl, { readRetryDelaysMs: [0, 0, 0] });
  assert.deepEqual(items, [{ id: 'c1' }]);
  assert.equal(posts.length, 1, 'actor는 한 번만 시작(중복 과금 금지)');
  assert.equal(polls, 3);
  assert.equal(datasetReads, 2);
});

test('runActor does not retry permanent read errors and gives up after the retry budget', async () => {
  const make = (pollResponse) => {
    let polls = 0;
    const fetchImpl = async (url) => {
      const u = String(url);
      if (u.includes('/acts/')) return { ok: true, text: async () => JSON.stringify({ data: { id: 'run-1', status: 'RUNNING', defaultDatasetId: 'ds-1' } }) };
      if (u.includes('/actor-runs/run-1')) { polls += 1; return pollResponse(); }
      throw new Error(`unexpected request ${u}`);
    };
    return { fetchImpl, polls: () => polls };
  };
  const config = { actors: { instagram: { id: 'actor', input: {} } }, apifyApiToken: 'secret', runTimeoutMs: 60_000, pollIntervalMs: 0 };
  const auth = make(() => ({ ok: false, status: 401, text: async () => 'unauthorized' }));
  await assert.rejects(() => runActor(config, 'instagram', targets, auth.fetchImpl, { readRetryDelaysMs: [0, 0, 0] }), /HTTP 401/);
  assert.equal(auth.polls(), 1, '401은 재시도 안 함');
  const down = make(() => { throw new TypeError('fetch failed'); });
  await assert.rejects(() => runActor(config, 'instagram', targets, down.fetchImpl, { readRetryDelaysMs: [0, 0, 0] }), /fetch failed/);
  assert.equal(down.polls(), 4, '처음 1번 + 재시도 3번');
});

test('every Apify request carries a timeout, and a hung/timeout read is retried with its cause code logged', async () => {
  const seen = [];
  let polls = 0;
  const fetchImpl = async (url, options = {}) => {
    const u = String(url);
    seen.push({ u, hasSignal: Boolean(options.signal) });
    if (u.includes('/acts/')) return { ok: true, text: async () => JSON.stringify({ data: { id: 'run-1', status: 'RUNNING', defaultDatasetId: 'ds-1' } }) };
    if (u.includes('/actor-runs/run-1')) {
      polls += 1;
      if (polls === 1) throw new TypeError('fetch failed', { cause: Object.assign(new Error('Headers Timeout Error'), { code: 'UND_ERR_HEADERS_TIMEOUT' }) });
      if (polls === 2) throw new DOMException('The operation was aborted due to timeout', 'TimeoutError');
      return { ok: true, text: async () => JSON.stringify({ data: { status: 'SUCCEEDED' } }) };
    }
    if (u.includes('/datasets/ds-1/items')) return { ok: true, text: async () => '[]' };
    throw new Error(`unexpected ${u}`);
  };
  const warnings = [];
  const original = console.warn;
  console.warn = (line) => warnings.push(String(line));
  try {
    await runActor({ actors: { instagram: { id: 'actor', input: {} } }, apifyApiToken: 'secret', runTimeoutMs: 60_000, pollIntervalMs: 0 },
      'instagram', targets, fetchImpl, { readRetryDelaysMs: [0, 0, 0] });
  } finally {
    console.warn = original;
  }
  assert.ok(seen.every((request) => request.hasSignal), '시작·상태·결과 요청 모두 시간 상한');
  assert.equal(polls, 3);
  assert.match(warnings[0], /UND_ERR_HEADERS_TIMEOUT/);
  assert.match(warnings[1], /request_timeout/);
  assert.doesNotMatch(warnings.join('\n'), /secret/, '토큰은 로그에 남기지 않는다');
});
