import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildFailureMessage, buildRecoveredText, evaluateFailureAlert, isOpenFailureAlert, markRecovered, notifyFailure, recoveryVerdict,
} from '../src/notify-failure.js';

const GITHUB_ENV = {
  GITHUB_REPOSITORY: 'owner/repo',
  GITHUB_RUN_ID: '200',
  GH_TOKEN: 'gh-token',
};

test('failure notification includes the operator mention and run URL', () => {
  const message = buildFailureMessage({
    SLACK_ASSIGNEE_OTHER: 'U_OPERATOR',
    FAILURE_RUN_URL: 'https://github.com/example/actions/runs/1',
  });
  assert.match(message, /<@U_OPERATOR>/);
  assert.match(message, /GitHub Actions 실패 로그 열기/);
});

test('posts failure notification to the configured Slack channel', async () => {
  let request;
  const fetchImpl = async (url, options) => {
    if (String(url).includes('api.github.com')) {
      return {
        ok: true,
        json: async () => ({
          workflow_runs: [{ id: 199, conclusion: 'success', updated_at: new Date().toISOString() }],
        }),
      };
    }
    request = { url, options };
    return { json: async () => ({ ok: true, ts: '1.2' }) };
  };
  const result = await notifyFailure({
    ...GITHUB_ENV,
    SLACK_BOT_TOKEN: 'token',
    SLACK_CHANNEL_ID: 'C1',
    SLACK_ASSIGNEE_OTHER: 'U1',
  }, fetchImpl);
  assert.equal(result.ok, true);
  assert.equal(JSON.parse(request.options.body).channel, 'C1');
});

test('suppresses a repeated monitor failure inside the cooldown', () => {
  const now = Date.parse('2026-10-26T01:00:00Z');
  const result = evaluateFailureAlert([
    { id: 200, conclusion: null, updated_at: '2026-10-26T01:00:00Z' },
    { id: 199, conclusion: 'failure', updated_at: '2026-10-26T00:30:00Z' },
  ], GITHUB_ENV, now);
  assert.equal(result.shouldNotify, false);
  assert.equal(result.reason, 'repeat-failure-cooldown');
});

test('notifies on the first failure after recovery', () => {
  const result = evaluateFailureAlert([
    { id: 199, conclusion: 'success', updated_at: '2026-10-26T00:30:00Z' },
  ], GITHUB_ENV, Date.parse('2026-10-26T01:00:00Z'));
  assert.equal(result.shouldNotify, true);
  assert.equal(result.reason, 'failure-after-success');
});

test('posts a reminder when the repeated failure cooldown expires', () => {
  const result = evaluateFailureAlert([
    { id: 199, conclusion: 'failure', updated_at: '2026-10-25T12:00:00Z' },
  ], GITHUB_ENV, Date.parse('2026-10-26T01:00:00Z'));
  assert.equal(result.shouldNotify, true);
  assert.equal(result.reason, 'repeat-failure-reminder');
});

test('does not call Slack when a repeated failure is suppressed', async () => {
  let slackCalled = false;
  const fetchImpl = async (url) => {
    if (String(url).includes('api.github.com')) {
      return {
        ok: true,
        json: async () => ({
          workflow_runs: [{ id: 199, conclusion: 'failure', updated_at: new Date().toISOString() }],
        }),
      };
    }
    slackCalled = true;
    return { json: async () => ({ ok: true }) };
  };
  const result = await notifyFailure({
    ...GITHUB_ENV,
    SLACK_BOT_TOKEN: 'token',
    SLACK_CHANNEL_ID: 'C1',
  }, fetchImpl);
  assert.equal(result.suppressed, true);
  assert.equal(slackCalled, false);
});

// 12-10: 12-09 인스타 일시 장애는 다음 회차에 저절로 회복됐는데 실패 알림이 남아 사람이 매번 정리해야 했다.

const FAIL_TEXT = ':rotating_light: *부정댓글 모니터링 실행 실패*\n담당자: <@U0B2Y0ZC8QZ>\n<https://github.com/x/y/actions/runs/1|GitHub Actions 실패 로그 열기>\n해당 실행의 댓글 수집 또는 Slack 전송이 완료되지 않았습니다.';
const ALERT_TS = '1796828349.824469';
const alertMs = Number(ALERT_TS) * 1000;
const healthy = [
  { platform: 'instagram', consecutive_failures: 0, last_success_at: new Date(alertMs + 40_000).toISOString() },
  { platform: 'tiktok', consecutive_failures: 0, last_success_at: new Date(alertMs - 3600e3).toISOString() },
];

test('recovery needs a real collection success after the alert and no platform still failing', () => {
  assert.equal(recoveryVerdict(healthy, alertMs).recovered, true);
  assert.equal(recoveryVerdict([{ ...healthy[0], consecutive_failures: 2 }, healthy[1]], alertMs).reason, 'still_failing:instagram');
  assert.equal(recoveryVerdict([{ ...healthy[0], last_success_at: new Date(alertMs - 1).toISOString() }, healthy[1]], alertMs).reason, 'no_success_after_alert');
  assert.equal(recoveryVerdict([], alertMs).recovered, false);
});

test('only open bot failure alerts are touched; recovered text keeps the log link', () => {
  assert.equal(isOpenFailureAlert({ bot_id: 'B1', text: FAIL_TEXT }), true);
  assert.equal(isOpenFailureAlert({ user: 'U1', text: FAIL_TEXT }), false, '사람 메시지 제외');
  const recovered = buildRecoveredText(FAIL_TEXT, alertMs + 60_000);
  assert.equal(isOpenFailureAlert({ bot_id: 'B1', text: recovered }), false, '두 번 고치지 않는다');
  assert.match(recovered.split('\n')[0], /^✅ \*부정댓글 모니터링 실행 실패 → 자동 회복\*/);
  assert.match(recovered, /GitHub Actions 실패 로그 열기/);
  assert.doesNotMatch(recovered, /완료되지 않았습니다/);
});

test('markRecovered edits (never deletes) a healed alert and leaves it alone while a platform still fails', async () => {
  const env = { SLACK_BOT_TOKEN: 't', SLACK_CHANNEL_ID: 'C1', SUPABASE_URL: 'https://db.example', SUPABASE_SERVICE_ROLE_KEY: 'k' };
  const run = async (health) => {
    const calls = [];
    const fetchImpl = async (url, options = {}) => {
      const u = new URL(url);
      calls.push({ path: u.pathname, body: options.body ? JSON.parse(options.body) : null });
      if (u.pathname.endsWith('conversations.history')) return Response.json({ ok: true, messages: [{ bot_id: 'B1', ts: ALERT_TS, text: FAIL_TEXT }, { bot_id: 'B1', ts: '1796828000.1', text: '다른 알림' }] });
      if (u.pathname.endsWith('platform_collection_health')) return Response.json(health);
      return Response.json({ ok: true });
    };
    const result = await markRecovered(env, fetchImpl, alertMs + 3600e3);
    return { result, calls };
  };
  const ok = await run(healthy);
  assert.equal(ok.result.updated, 1);
  const update = ok.calls.find((c) => c.path.endsWith('chat.update'));
  assert.equal(update.body.ts, ALERT_TS);
  assert.ok(!ok.calls.some((c) => c.path.endsWith('chat.delete')));
  const failing = await run([{ ...healthy[0], consecutive_failures: 3 }]);
  assert.equal(failing.result.updated, 0);
  assert.ok(!failing.calls.some((c) => c.path.endsWith('chat.update')));
});
