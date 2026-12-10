export function buildFailureMessage(env = process.env) {
  const owner = String(env.SLACK_ASSIGNEE_OTHER || '').trim();
  const runUrl = String(env.FAILURE_RUN_URL || '').trim();
  const lines = [
    '🚨 *부정댓글 모니터링 실행 실패*',
    owner ? `담당자: <@${owner}>` : '',
    runUrl ? `<${runUrl}|GitHub Actions 실패 로그 열기>` : '',
    '해당 실행의 댓글 수집 또는 Slack 전송이 완료되지 않았습니다.',
  ];
  return lines.filter(Boolean).join('\n');
}

const DEFAULT_FAILURE_ALERT_COOLDOWN_HOURS = 12;

function parseTime(value) {
  const parsed = Date.parse(String(value || ''));
  return Number.isFinite(parsed) ? parsed : null;
}

export function evaluateFailureAlert(runs, env = process.env, now = Date.now()) {
  const currentRunId = String(env.GITHUB_RUN_ID || '').trim();
  const configuredCooldown = Number(
    env.MONITOR_FAILURE_ALERT_COOLDOWN_HOURS || DEFAULT_FAILURE_ALERT_COOLDOWN_HOURS,
  );
  const cooldownMs = (
    Number.isFinite(configuredCooldown) && configuredCooldown > 0
      ? configuredCooldown
      : DEFAULT_FAILURE_ALERT_COOLDOWN_HOURS
  ) * 3600e3;
  const previous = (runs || [])
    .filter((run) => String(run?.id || '') !== currentRunId)
    .filter((run) => ['success', 'failure', 'cancelled', 'timed_out', 'action_required'].includes(run?.conclusion))
    .map((run) => ({ ...run, timestamp: parseTime(run.updated_at || run.run_started_at || run.created_at) }))
    .filter((run) => run.timestamp != null && run.timestamp <= now)
    .sort((left, right) => right.timestamp - left.timestamp)[0] || null;

  if (!previous || previous.conclusion === 'success') {
    return { shouldNotify: true, reason: previous ? 'failure-after-success' : 'no-history', previous };
  }
  if (now - previous.timestamp < cooldownMs) {
    return { shouldNotify: false, reason: 'repeat-failure-cooldown', previous, cooldownMs };
  }
  return { shouldNotify: true, reason: 'repeat-failure-reminder', previous, cooldownMs };
}

async function fetchRecentMonitorRuns(env, fetchImpl) {
  const repo = String(env.GITHUB_REPOSITORY || '').trim();
  const token = String(env.GH_TOKEN || env.GITHUB_TOKEN || '').trim();
  if (!repo || !token) throw new Error('Missing GitHub failure-dedupe configuration');
  const response = await fetchImpl(
    `https://api.github.com/repos/${repo}/actions/workflows/monitor.yml/runs?per_page=20`,
    {
      headers: {
        authorization: `Bearer ${token}`,
        accept: 'application/vnd.github+json',
        'user-agent': 'negative-comment-monitor-failure-alert',
      },
    },
  );
  if (!response.ok) {
    throw new Error(`GitHub API ${response.status}: ${(await response.text()).slice(0, 200)}`);
  }
  const payload = await response.json();
  return payload.workflow_runs || [];
}

export async function notifyFailure(env = process.env, fetchImpl = fetch) {
  const token = String(env.SLACK_BOT_TOKEN || '').trim();
  const channel = String(env.SLACK_CHANNEL_ID || '').trim();
  if (!token || !channel) throw new Error('Missing Slack failure notification configuration');

  try {
    const runs = await fetchRecentMonitorRuns(env, fetchImpl);
    const decision = evaluateFailureAlert(runs, env);
    if (!decision.shouldNotify) {
      console.log(`[notify-failure] suppressed: ${decision.reason}`);
      return { ok: true, suppressed: true, reason: decision.reason };
    }
  } catch (error) {
    // Failure alerts are a safety net. If GitHub history itself cannot be read,
    // fail open and preserve the first visible signal instead of hiding an outage.
    console.error(`[notify-failure] dedupe unavailable; posting alert: ${error.message}`);
  }

  const response = await fetchImpl('https://slack.com/api/chat.postMessage', {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ channel, text: buildFailureMessage(env) }),
  });
  const payload = await response.json();
  if (!payload.ok) throw new Error(`Slack API: ${payload.error || 'unknown_error'}`);
  return payload;
}

// 12-10: 일시 장애(12-09 인스타 'fetch failed' 3연속)는 바로 다음 회차에 저절로 회복됐는데,
// 실패 알림만 남아 사람이 매번 원인 확인·삭제를 해야 했다. 다음 회차가 성공하고 플랫폼 수집 상태가
// 실제로 정상(연속 실패 0, 알림 이후 성공 기록)일 때만 기존 실패 알림에 '자동 회복'을 표시한다.
// 알림은 지우지 않는다(이력 보존). 상태를 못 읽으면 아무것도 바꾸지 않는다.
const FAILURE_TITLE = '*부정댓글 모니터링 실행 실패*';
const RECOVERED_MARK = '자동 회복';
const HEALTH_PLATFORMS = ['instagram', 'tiktok', 'youtube'];

function kstClock(ms) {
  const iso = new Date(ms + 9 * 3600e3).toISOString();
  return `${iso.slice(5, 7)}/${iso.slice(8, 10)} ${iso.slice(11, 16)}`;
}

export function isOpenFailureAlert(message) {
  const text = String(message?.text || '');
  return Boolean(message?.bot_id) && text.includes(FAILURE_TITLE) && !text.includes(RECOVERED_MARK);
}

// 실패 알림 시각 이후 실제 수집 성공이 있었고, 지금 연속 실패 중인 플랫폼이 없어야 회복.
export function recoveryVerdict(healthRows, alertMs) {
  const rows = (healthRows || []).filter((row) => HEALTH_PLATFORMS.includes(row?.platform));
  if (!rows.length) return { recovered: false, reason: 'no_health_rows' };
  const failing = rows.filter((row) => Number(row.consecutive_failures || 0) > 0).map((row) => row.platform);
  if (failing.length) return { recovered: false, reason: `still_failing:${failing.join(',')}` };
  const succeededAfter = rows.some((row) => (Date.parse(row.last_success_at || '') || 0) > alertMs);
  if (!succeededAfter) return { recovered: false, reason: 'no_success_after_alert' };
  return { recovered: true, reason: 'healthy' };
}

export function buildRecoveredText(originalText, nowMs) {
  const lines = String(originalText || '').split('\n');
  lines[0] = `✅ *부정댓글 모니터링 실행 실패 → ${RECOVERED_MARK}* (${kstClock(nowMs)} KST 다음 실행에서 수집 정상 확인 · 조치 필요 없음)`;
  return lines.filter((line) => !/^해당 실행의 댓글 수집/.test(line)).join('\n');
}

export async function markRecovered(env = process.env, fetchImpl = fetch, now = Date.now()) {
  const token = String(env.SLACK_BOT_TOKEN || '').trim();
  const channel = String(env.SLACK_CHANNEL_ID || '').trim();
  const supabaseUrl = String(env.SUPABASE_URL || '').trim();
  const supabaseKey = String(env.SUPABASE_SERVICE_ROLE_KEY || '').trim();
  if (!token || !channel || !supabaseUrl || !supabaseKey) return { ok: true, skipped: 'missing_config' };
  const oldest = ((now - 48 * 3600e3) / 1000).toFixed(6);
  const history = await (await fetchImpl(
    `https://slack.com/api/conversations.history?channel=${encodeURIComponent(channel)}&oldest=${oldest}&limit=200`,
    { headers: { authorization: `Bearer ${token}` } },
  )).json();
  if (!history.ok) throw new Error(`Slack history: ${history.error || 'unknown_error'}`);
  const open = (history.messages || []).filter(isOpenFailureAlert);
  if (!open.length) return { ok: true, open: 0, updated: 0 };
  const healthResponse = await fetchImpl(
    `${supabaseUrl}/rest/v1/platform_collection_health?platform=in.(${HEALTH_PLATFORMS.join(',')})&select=platform,consecutive_failures,last_success_at`,
    { headers: { apikey: supabaseKey, authorization: `Bearer ${supabaseKey}` } },
  );
  if (!healthResponse.ok) throw new Error(`platform health ${healthResponse.status}`);
  const health = await healthResponse.json();
  let updated = 0;
  const skipped = [];
  for (const message of open) {
    const verdict = recoveryVerdict(health, Number(message.ts) * 1000);
    if (!verdict.recovered) { skipped.push(verdict.reason); continue; }
    const result = await (await fetchImpl('https://slack.com/api/chat.update', {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ channel, ts: message.ts, text: buildRecoveredText(message.text, now) }),
    })).json();
    if (result.ok) updated += 1;
    else skipped.push(`update_failed:${result.error || 'unknown'}`);
  }
  return { ok: true, open: open.length, updated, skipped };
}

if (import.meta.url === `file://${process.argv[1].replace(/\\/g, '/')}`) {
  (process.argv.includes('--recovered') ? markRecovered().then((r) => console.log(JSON.stringify(r))) : notifyFailure()).catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
