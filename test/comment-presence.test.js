import test from 'node:test';
import assert from 'node:assert/strict';
import { PRESENCE_LIMIT, checkCommentPresence, presenceVerdict, summarizePresenceItems } from '../src/comment-presence.js';
import { runCommentReviewDigest } from '../src/comment-review-digest.js';

const IG = 'https://www.instagram.com/p/DgcmdPCGud_/';
const igRow = { id: 13703, platform: 'instagram', source: null, post_url: `${IG}?utm_source=ig_web_copy_link`, comment_id: '18116077031238759',
  product_name: 'BB', channel_category: '바이럴 (배너)', review_decision: null, hidden_confirmed: false,
  slack_channel_id: 'C0BHD9S69JA', slack_ts: '1796257545.192739', alerted_at: '2026-12-03T04:00:00Z' };
const igEmptyRow = { ...igRow, id: 13702, post_url: 'https://www.instagram.com/p/DgaDe__GhcF/', comment_id: '18659362264008582', slack_ts: '1796257544.096429' };
const ttRow = { id: 13708, platform: 'tiktok', post_url: 'https://www.tiktok.com/@issuebox_/photo/7669759063613295890', comment_id: '7714618759490929414',
  product_name: 'JD멜', channel_category: '위성채널', review_decision: null, hidden_confirmed: false,
  slack_ts: '1796257552.340719', alerted_at: '2026-12-03T04:00:00Z' };
const presence = { maxPostsPerPlatform: 40 };
const parent = '1796270000.123456';

const igComment = (id) => ({ postUrl: IG, id, text: 'x', ownerUsername: 'ufo__red' });

test('instagram: full list without the comment → gone; still there → present', () => {
  const posts = summarizePresenceItems('instagram', [igComment('a'), igComment('b')]);
  assert.deepEqual(presenceVerdict(igRow, posts), { state: 'gone', reason: 'not_in_full_comment_list' });
  const again = summarizePresenceItems('instagram', [igComment('18116077031238759')]);
  assert.equal(presenceVerdict(igRow, again).state, 'present');
});

test('instagram: list cut at the limit → unknown (keep reminding)', () => {
  const many = Array.from({ length: PRESENCE_LIMIT }, (_, i) => igComment(`c${i}`));
  assert.deepEqual(presenceVerdict(igRow, summarizePresenceItems('instagram', many)), { state: 'unknown', reason: 'comment_list_truncated' });
});

test("instagram: 'Empty or private' answer for a post with no comments → gone", () => {
  const posts = summarizePresenceItems('instagram', [{ url: igEmptyRow.post_url, inputUrl: igEmptyRow.post_url, error: 'no_items', errorDescription: 'Empty or private data for provided input' }]);
  assert.deepEqual(presenceVerdict(igEmptyRow, posts), { state: 'gone', reason: 'post_has_no_public_comments' });
});

test('tiktok: replies must be fully returned before calling a comment gone', () => {
  const base = { videoWebUrl: ttRow.post_url };
  const top = { ...base, cid: 'p1', repliesToId: null, replyCommentTotal: 2 };
  const partial = summarizePresenceItems('tiktok', [top, { ...base, cid: 'r1', repliesToId: 'p1' }]);
  assert.equal(presenceVerdict(ttRow, partial).state, 'unknown');
  const full = summarizePresenceItems('tiktok', [top, { ...base, cid: 'r1', repliesToId: 'p1' }, { ...base, cid: 'r2', repliesToId: 'p1' }]);
  assert.equal(presenceVerdict(ttRow, full).state, 'gone');
  const reply = summarizePresenceItems('tiktok', [top, { ...base, cid: '7714618759490929414', repliesToId: 'p1' }, { ...base, cid: 'r2', repliesToId: 'p1' }]);
  assert.equal(presenceVerdict(ttRow, reply).state, 'present');
});

test('ad comments, YouTube and failed actor runs are never called gone', async () => {
  const rows = [{ ...igRow, id: 1, source: 'meta_ads' }, { ...igRow, id: 2, platform: 'youtube', post_url: 'https://www.youtube.com/watch?v=abcdefg' }, { ...igRow, id: 3 }];
  const { verdicts } = await checkCommentPresence(rows, presence, fetch, async () => { throw new Error('boom'); });
  assert.deepEqual([...verdicts.values()].map((v) => v.state), ['unknown', 'unknown', 'unknown']);
});

test('no Apify token → presence check skipped, everything stays in the reminder', async () => {
  const { verdicts, skipped } = await checkCommentPresence([igRow], null);
  assert.equal(skipped, 'no_apify_token');
  assert.equal(verdicts.size, 0);
});

// 12-03 실사례: 크봉이 배너 댓글 2개가 이미 지워졌는데 리마인드가 나갔다.
test('digest: gone comments are auto-completed only when explicitly requested (card kept, buttons removed)', async () => {
  const now = Date.parse('2026-12-03T09:00:30Z'); // 18:00 KST
  const config = { supabaseUrl: 'https://db.example', supabaseKey: 'k', slackBotToken: 't', slackAssignees: { other: 'UOTHER', satelliteOverride: 'USAT' } };
  const calls = [];
  const fetchImpl = async (url, options = {}) => {
    const u = new URL(url);
    const body = options.body ? JSON.parse(options.body) : null;
    calls.push({ path: u.pathname, method: options.method || 'GET', query: u.search, body });
    if (u.pathname.endsWith('negative_comment_alerts')) return options.method === 'PATCH' ? new Response(null, { status: 204 }) : Response.json([igRow, igEmptyRow, ttRow]);
    if (u.pathname.endsWith('cost_usage_ledger')) return Response.json(options.method === 'POST' ? [{}] : []);
    if (u.pathname.endsWith('alert_threads')) return Response.json([{ slack_ts: parent }]);
    if (u.pathname.endsWith('conversations.replies')) {
      const ts = u.searchParams.get('ts');
      return Response.json({ ok: true, messages: [{ ts, text: 'card', blocks: [{ type: 'section', text: { type: 'mrkdwn', text: 'card' } }, { type: 'actions', elements: [] }] }] });
    }
    return Response.json({ ok: true, ts: '9.9' });
  };
  const runner = async (_c, platform) => (platform === 'instagram'
    ? [igComment('other'), { url: igEmptyRow.post_url, errorDescription: 'Empty or private data for provided input', error: 'no_items' }]
    : [{ videoWebUrl: ttRow.post_url, cid: '7714618759490929414', repliesToId: null }]);
  const result = await runCommentReviewDigest({ config, now, dryRun: false, fetchImpl, presence, presenceRunner: runner, resolveGone: true });
  assert.equal(result.status, 'sent');
  assert.equal(result.count, 1, '틱톡 1건만 리마인드');
  assert.equal(result.presence.gone, 2);
  const patches = calls.filter((c) => c.method === 'PATCH');
  assert.deepEqual(patches.map((c) => c.query), ['?id=eq.13703', '?id=eq.13702']);
  assert.ok(patches.every((c) => c.body.review_decision === 'complete' && c.body.reviewed_by === 'auto:comment_gone'));
  const updates = calls.filter((c) => c.path.endsWith('chat.update'));
  assert.equal(updates.length, 2);
  assert.ok(updates.every((c) => !c.body.blocks.some((b) => b.type === 'actions') && /자동 처리 완료/.test(JSON.stringify(c.body.blocks))));
  assert.equal(calls.filter((c) => c.path.endsWith('chat.delete')).length, 0, '카드는 지우지 않는다');
  const post = calls.find((c) => c.path.endsWith('chat.postMessage'));
  assert.equal(post.body.thread_ts, parent);
  assert.match(post.body.text, /\*1건\*/);
  assert.doesNotMatch(post.body.text, /18116077031238759|18659362264008582/);
});

test('digest: reminder-only run skips gone comments without updating the DB rows or existing cards', async () => {
  const now = Date.parse('2026-12-03T09:00:30Z');
  const config = { supabaseUrl: 'https://db.example', supabaseKey: 'k', slackBotToken: 't', slackAssignees: { other: 'UOTHER' } };
  const calls = [];
  const fetchImpl = async (url, options = {}) => {
    const u = new URL(url);
    calls.push([u.pathname, options.method || 'GET']);
    if (u.pathname.endsWith('negative_comment_alerts')) return Response.json([igRow, ttRow]);
    if (u.pathname.endsWith('cost_usage_ledger')) return Response.json(options.method === 'POST' ? [{}] : []);
    if (u.pathname.endsWith('alert_threads')) return Response.json([{ slack_ts: parent }]);
    return Response.json({ ok: true, ts: '9.9' });
  };
  const result = await runCommentReviewDigest({ config, now, dryRun: false, presence, fetchImpl,
    presenceRunner: async (_c, platform) => (platform === 'instagram'
      ? [igComment('other')]
      : [{ videoWebUrl: ttRow.post_url, cid: ttRow.comment_id, repliesToId: null }]) });
  assert.equal(result.status, 'sent');
  assert.equal(result.count, 1);
  assert.equal(result.presence.gone, 1);
  assert.equal(result.presence.resolve, undefined);
  assert.deepEqual(calls, [
    ['/rest/v1/negative_comment_alerts', 'GET'],
    ['/rest/v1/cost_usage_ledger', 'GET'],
    ['/rest/v1/alert_threads', 'GET'],
    ['/rest/v1/cost_usage_ledger', 'POST'],
    ['/api/chat.postMessage', 'POST'],
  ]);
});

test('digest: when every comment is gone, reminder-only sends and writes nothing', async () => {
  const now = Date.parse('2026-12-03T09:00:30Z');
  const config = { supabaseUrl: 'https://db.example', supabaseKey: 'k', slackBotToken: 't', slackAssignees: { other: 'UOTHER' } };
  const calls = [];
  const fetchImpl = async (url, options = {}) => {
    const u = new URL(url);
    calls.push([u.pathname, options.method || 'GET']);
    if (u.pathname.endsWith('negative_comment_alerts')) return options.method === 'PATCH' ? new Response(null, { status: 204 }) : Response.json([igRow]);
    if (u.pathname.endsWith('conversations.replies')) return Response.json({ ok: false, error: 'thread_not_found' });
    return Response.json([{}]);
  };
  const result = await runCommentReviewDigest({ config, now, dryRun: false, fetchImpl, presence, presenceRunner: async () => [igComment('other')] });
  assert.equal(result.status, 'empty');
  assert.deepEqual(calls, [['/rest/v1/negative_comment_alerts', 'GET']]);
});
