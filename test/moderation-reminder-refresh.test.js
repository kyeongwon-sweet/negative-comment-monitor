import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildUnresolvedMessage, groupUnresolvedModerationRows, parseReminderRunKey, refreshTrackedReminders,
  reminderRunKey, rewriteReminderText,
} from '../src/moderation-execution-watchdog.js';

const CFG = {
  supabaseUrl: 'https://db.test', supabaseKey: 'svc', slackBotToken: 'bot', slackChannelId: 'CMAIN',
  slackWorkspaceHost: 'workspace.test', managedChannelCategories: ['온드미디어', '위성채널'], maxLinksPerMessage: 12,
  slackAssignees: { satellite: 'U_SAT', other: 'U_OTHER', jd: {}, p: {}, jg: {} },
};
const json = (body, status = 200) => ({ ok: status < 300, status, json: async () => body, text: async () => JSON.stringify(body) });
const rows = [13489, 13490, 13491].map((id, i) => ({
  id, platform: 'instagram', source: null, post_url: `https://www.instagram.com/reel/p${i}/`, review_decision: null,
  hidden_confirmed: false, product_name: 'BB', channel_category: '협찬 (인플루언서)', slack_channel_id: 'CMAIN', slack_ts: `1795998006.00000${i}`,
}));

test('원장 키는 채널·ts·생략건수·행ID를 왕복한다', () => {
  const key = reminderRunKey('CMAIN', '1795999323.609739', ['13489', '13490'], 3);
  assert.deepEqual(parseReminderRunKey(key), { channel: 'CMAIN', ts: '1795999323.609739', omitted: 3, rowIds: ['13489', '13490'] });
  assert.equal(parseReminderRunKey('moderation-unconfirmed:2026-12-02:abc'), null);
});

test('12-02 재발방지: 처리된 줄은 ✅ 처리됨으로, 전부 처리되면 메시지를 처리 완료로 바꾼다', () => {
  const [group] = groupUnresolvedModerationRows(rows, CFG);
  const text = buildUnresolvedMessage(CFG, group);
  const tracked = { rowIds: ['13489', '13490', '13491'], omitted: 0 };
  const partial = rewriteReminderText(text, tracked, new Set(['13490']));
  assert.equal(partial.done, false);
  const linkLines = partial.text.split('\n').filter((l) => l.startsWith('• '));
  assert.equal(linkLines[0].includes('reel/p0'), true);
  assert.equal(linkLines[1], '• ✅ 처리됨');
  assert.equal(linkLines[2].includes('reel/p2'), true);
  assert.equal(rewriteReminderText(partial.text, tracked, new Set(['13490'])), null, '바뀐 게 없으면 수정 안 함');
  const done = rewriteReminderText(partial.text, tracked, new Set(['13489', '13490', '13491']));
  assert.equal(done.done, true);
  assert.match(done.text, /^✅ \*처리 완료\* · instagram · 3건/);
  assert.match(done.text, /이 리마인드에 있던 3건은 모두 처리됐습니다/);
  assert.doesNotMatch(done.text, /처리 카드|archives/);
});

test('refreshTrackedReminders: 처리 상태를 조회해 chat.update하고, 다 끝난 리마인드는 원장에서 지운다', async () => {
  const [group] = groupUnresolvedModerationRows(rows, CFG);
  const text = buildUnresolvedMessage(CFG, group);
  const runKey = reminderRunKey('CMAIN', '1795999323.609739', ['13489', '13490', '13491'], 0);
  const calls = [];
  const fetchImpl = async (input, init = {}) => {
    const url = String(input);
    calls.push({ url, method: init.method || 'GET', body: init.body });
    if (url.includes('/cost_usage_ledger?select=run_key')) return json([{ run_key: runKey }]);
    if (url.includes('/negative_comment_alerts')) {
      return json([
        { id: 13489, review_decision: 'complete', hidden_confirmed: false },
        { id: 13490, review_decision: 'complete', hidden_confirmed: false },
        { id: 13491, review_decision: 'complete', hidden_confirmed: false },
      ]);
    }
    if (url.includes('conversations.replies')) return json({ ok: true, messages: [{ ts: '1795999323.609739', text }] });
    if (url.endsWith('/chat.update')) return json({ ok: true });
    if (url.includes('/cost_usage_ledger?run_key=eq.')) return json(null, 204);
    throw new Error(`unexpected ${url}`);
  };
  const summary = await refreshTrackedReminders(CFG, fetchImpl, Date.parse('2026-11-30T01:00:00Z'));
  assert.deepEqual(summary, { tracked: 1, updated: 1, completed: 1, gone: 0 });
  const update = JSON.parse(calls.find((c) => c.url.endsWith('/chat.update')).body);
  assert.equal(update.ts, '1795999323.609739');
  assert.match(update.text, /처리 완료/);
  assert.ok(calls.some((c) => c.method === 'DELETE' && c.url.includes('cost_usage_ledger?run_key=eq.')));
});

test('처리된 건이 없으면 슬랙을 건드리지 않는다', async () => {
  const runKey = reminderRunKey('CMAIN', '1.1', ['13489'], 0);
  const calls = [];
  const summary = await refreshTrackedReminders(CFG, async (input) => {
    const url = String(input); calls.push(url);
    if (url.includes('select=run_key')) return json([{ run_key: runKey }]);
    if (url.includes('/negative_comment_alerts')) return json([{ id: 13489, review_decision: null, hidden_confirmed: false }]);
    throw new Error(`unexpected ${url}`);
  });
  assert.deepEqual(summary, { tracked: 1, updated: 0, completed: 0, gone: 0 });
  assert.equal(calls.some((u) => u.includes('slack.com')), false);
});

test('12-04: Slack이 돌려준 :warning: 제목도 전부 처리되면 처리 완료로 바뀐다', () => {
  const text = [':warning: *실제 숨김 미확인* · tiktok · 1건', '• <https://x|영상 열기> · <https://y|처리 카드>'].join('\n');
  const done = rewriteReminderText(text, { rowIds: ['7'], omitted: 0 }, new Set(['7']));
  assert.match(done.text, /^✅ \*처리 완료\* · tiktok · 1건/);
});
