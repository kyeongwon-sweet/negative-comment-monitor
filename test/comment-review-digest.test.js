import test from 'node:test';
import assert from 'node:assert/strict';
import { buildDigestText, reviewSlot, runCommentReviewDigest } from '../src/comment-review-digest.js';

const now = Date.parse('2026-12-03T05:01:00Z');
const config = {
  supabaseUrl: 'https://db.example', supabaseKey: 'test-only', slackBotToken: 'test-only',
  slackAssignees: { jd: { viral: 'UEDITOR' }, bb: { sponsorship: 'UCREW' }, other: 'UOTHER' },
};
const pending = { id: 1, platform: 'youtube', post_url: 'https://www.youtube.com/watch?v=v', comment_id: 'item1',
  product_name: 'JD복', channel_category: '바이럴 (영상)', review_decision: null, hidden_confirmed: false,
  alerted_at: '2026-12-03T04:00:00Z' };
const manual = { ...pending, id: 2, comment_id: 'item2', review_decision: 'manual_required',
  product_name: 'BB초', channel_category: '협찬 (인플루언서)' };
const parent = '1796270000.123456';
const previousParent = '1796170000.123456';

test('comment digest resolves 09:00, 14:00 and 18:00 KST separately', () => {
  for (const [utc, kst] of [['00:00', '09:00'], ['05:00', '14:00'], ['09:00', '18:00']]) {
    assert.equal(reviewSlot(Date.parse(`2026-12-03T${utc}:00Z`)).runKey, `comment-review-digest:2026-12-03:${kst}`);
  }
  assert.equal(reviewSlot(Date.parse('2026-12-03T06:00:00Z')), null);
});

test('digest groups by assignee and gives the requested post URL and ID without quoting comment text', () => {
  const text = buildDigestText(config, reviewSlot(now), [{ ...pending, comment_text: 'do not quote' }, manual]);
  assert.match(text, /<@UEDITOR>[\s\S]*\[쫀득바\].*lc=item1\|게시물 열기> · 댓글 ID: item1/);
  assert.match(text, /<@UCREW>[\s\S]*\[크봉이\].*댓글 ID: item2 · 수동 처리 필요/);
  assert.doesNotMatch(text, /do not quote/);
  const short = buildDigestText(config, reviewSlot(now), [pending, manual], 1);
  assert.match(short, /<@UCREW>[\s\S]*외 1건/);
});

function simulate({ rows, claim = [{}], slack = { ok: true, ts: '1.2' }, legacy = false, thread = true }) {
  const calls = [];
  const fetchImpl = async (url, options) => {
    const u = new URL(url);
    calls.push({ url: u, method: options.method || 'GET', body: options.body && JSON.parse(options.body) });
    if (u.pathname.endsWith('negative_comment_alerts')) return Response.json(rows);
    if (u.pathname.endsWith('alert_threads')) return Response.json(thread ? [{ slack_ts: u.searchParams.get('kst_date') === 'eq.2026-12-02' ? previousParent : parent }] : []);
    if (u.pathname.endsWith('cost_usage_ledger')) return Response.json(options.method === 'POST' ? claim : legacy ? [{}] : []);
    return Response.json(slack);
  };
  return { calls, fetchImpl };
}

test('dry run filters processed comments, bounds the DB lookback and performs no writes', async () => {
  const { calls, fetchImpl } = simulate({ rows: [pending, manual, { ...pending, id: 3, hidden_confirmed: true }, { ...pending, id: 4, review_decision: 'complete' }] });
  assert.deepEqual(await runCommentReviewDigest({ config, now, fetchImpl }), { status: 'dry-run', count: 2, slot: '14:00', threads: 1, skippedNoThread: 0 });
  assert.deepEqual(calls.map(c => c.method), ['GET', 'GET', 'GET']);
  assert.deepEqual(calls[0].url.searchParams.getAll('alerted_at'), ['gte.2026-12-02T05:01:00.000Z', 'lte.2026-12-03T05:01:00.000Z']);
});

test('only a new claimed existing thread receives a non-broadcast reply', async () => {
  for (const [options, status, methods] of [
    [{ rows: [] }, 'empty', ['GET']],
    [{ rows: [pending], legacy: true }, 'already-sent', ['GET', 'GET']],
    [{ rows: [pending], claim: [] }, 'already-sent', ['GET', 'GET', 'GET', 'POST']],
    [{ rows: [pending], thread: false }, 'no-existing-thread', ['GET', 'GET', 'GET']],
    [{ rows: [pending] }, 'sent', ['GET', 'GET', 'GET', 'POST', 'POST']],
  ]) {
    const { calls, fetchImpl } = simulate(options);
    assert.equal((await runCommentReviewDigest({ config, now, dryRun: false, fetchImpl })).status, status);
    assert.deepEqual(calls.map(x => x.method), methods);
    if (status === 'sent') {
      const post = calls.find(call => call.url.pathname.endsWith('chat.postMessage'));
      assert.equal(post.body.channel, 'C0BHD9S69JA');
      assert.equal(post.body.thread_ts, parent);
      assert.equal(post.body.reply_broadcast, false);
    }
  }
  const outside = simulate({ rows: [pending] });
  assert.equal((await runCommentReviewDigest({ config, now: now + 3600_000, dryRun: false, fetchImpl: outside.fetchImpl })).status, 'outside-slot');
  assert.deepEqual(outside.calls, []);
});

test('a reply is grouped by original KST day and thread, with separate idempotency keys', async () => {
  const beforeMidnightKst = { ...pending, id: 3, comment_id: 'item3', alerted_at: '2026-12-02T14:59:00Z' };
  const { calls, fetchImpl } = simulate({ rows: [pending, { ...pending, id: 4, comment_id: 'item4' }, beforeMidnightKst] });
  const result = await runCommentReviewDigest({ config, now, dryRun: false, fetchImpl });
  assert.equal(result.count, 3);
  assert.deepEqual(result.replies.map(r => [r.threadTs, r.count]), [[parent, 2], [previousParent, 1]]);
  const lookups = calls.filter(c => c.url.pathname.endsWith('alert_threads'));
  assert.deepEqual(lookups.map(c => c.url.searchParams.get('kst_date')), ['eq.2026-12-03', 'eq.2026-12-02']);
  assert.ok(lookups.every(c => c.url.searchParams.get('channel_category') === 'eq.쫀득바|바이럴 (영상)'));
  const claims = calls.filter(c => c.url.pathname.endsWith('cost_usage_ledger') && c.method === 'POST');
  assert.deepEqual(claims.map(c => c.body.run_key), [parent, previousParent].map(ts => `comment-review-digest:2026-12-03:14:00:thread:${ts}`));
});

test('a deleted parent never falls back to a channel message', async () => {
  const { calls, fetchImpl } = simulate({ rows: [pending], slack: { ok: false, error: 'thread_not_found' } });
  const result = await runCommentReviewDigest({ config, now, dryRun: false, fetchImpl });
  assert.equal(result.status, 'no-existing-thread');
  assert.equal(result.skippedNoThread, 1);
  const posts = calls.filter(c => c.url.pathname.endsWith('chat.postMessage'));
  assert.equal(posts.length, 1);
  assert.equal(posts[0].body.thread_ts, parent);
});

test('a definitive Slack rejection releases only the matching slot claim', async () => {
  const { calls, fetchImpl } = simulate({ rows: [pending], slack: { ok: false, error: 'channel_not_found' } });
  await assert.rejects(runCommentReviewDigest({ config, now, dryRun: false, fetchImpl }), /channel_not_found/);
  assert.equal(calls.at(-1).method, 'DELETE');
  assert.equal(calls.at(-1).url.searchParams.get('run_key'), `eq.comment-review-digest:2026-12-03:14:00:thread:${parent}`);
});
