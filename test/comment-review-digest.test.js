import test from 'node:test';
import assert from 'node:assert/strict';
import { buildDigestText, reviewSlot, runCommentReviewDigest } from '../src/comment-review-digest.js';

const now = Date.parse('2026-12-03T05:01:00Z');
const config = {
  supabaseUrl: 'https://db.example', supabaseKey: 'test-only', slackBotToken: 'test-only',
  slackAssignees: { jd: { viral: 'UEDITOR' }, bb: { sponsorship: 'UCREW' }, other: 'UOTHER' },
};
const pending = { id: 1, platform: 'youtube', post_url: 'https://www.youtube.com/watch?v=v', comment_id: 'item1',
  product_name: 'JD복', channel_category: '바이럴 (영상)', review_decision: null, hidden_confirmed: false };
const manual = { ...pending, id: 2, comment_id: 'item2', review_decision: 'manual_required',
  product_name: 'BB초', channel_category: '협찬 (인플루언서)' };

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

function simulate({ rows, claim = [{}], slack = { ok: true, ts: '1.2' } }) {
  const calls = [];
  const fetchImpl = async (url, options) => {
    const u = new URL(url);
    calls.push({ url: u, method: options.method || 'GET', body: options.body && JSON.parse(options.body) });
    if (u.pathname.endsWith('negative_comment_alerts')) return Response.json(rows);
    if (u.pathname.endsWith('cost_usage_ledger')) return Response.json(options.method === 'POST' ? claim : {});
    return Response.json(slack);
  };
  return { calls, fetchImpl };
}

test('dry run filters processed comments, bounds the DB lookback and performs no writes', async () => {
  const { calls, fetchImpl } = simulate({ rows: [pending, manual, { ...pending, id: 3, hidden_confirmed: true }, { ...pending, id: 4, review_decision: 'complete' }] });
  assert.deepEqual(await runCommentReviewDigest({ config, now, fetchImpl }), { status: 'dry-run', count: 2, slot: '14:00' });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].method, 'GET');
  assert.deepEqual(calls[0].url.searchParams.getAll('alerted_at'), ['gte.2026-12-02T05:01:00.000Z', 'lte.2026-12-03T05:01:00.000Z']);
});

test('only one nonempty claimed digest posts to the named Slack channel', async () => {
  for (const [options, status, methods] of [
    [{ rows: [] }, 'empty', ['GET']],
    [{ rows: [pending], claim: [] }, 'already-sent', ['GET', 'POST']],
    [{ rows: [pending] }, 'sent', ['GET', 'POST', 'POST']],
  ]) {
    const { calls, fetchImpl } = simulate(options);
    assert.equal((await runCommentReviewDigest({ config, now, dryRun: false, fetchImpl })).status, status);
    assert.deepEqual(calls.map(x => x.method), methods);
    if (status === 'sent') assert.equal(calls[2].body.channel, 'C0BHD9S69JA');
  }
  const outside = simulate({ rows: [pending] });
  assert.equal((await runCommentReviewDigest({ config, now: now + 3600_000, dryRun: false, fetchImpl: outside.fetchImpl })).status, 'outside-slot');
  assert.deepEqual(outside.calls, []);
});

test('a definitive Slack rejection releases only the matching slot claim', async () => {
  const { calls, fetchImpl } = simulate({ rows: [pending], slack: { ok: false, error: 'channel_not_found' } });
  await assert.rejects(runCommentReviewDigest({ config, now, dryRun: false, fetchImpl }), /channel_not_found/);
  assert.equal(calls[3].method, 'DELETE');
  assert.equal(calls[3].url.searchParams.get('run_key'), 'eq.comment-review-digest:2026-12-03:14:00');
});
