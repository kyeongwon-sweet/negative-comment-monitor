import { pathToFileURL } from 'node:url';
import { loadModerationExecutionWatchdogConfig } from './moderation-execution-watchdog.js';
import { isHiddenConfirmed, isUnresolvedModeration } from './moderation-state.js';
import { commentDeepLink, productGroup, productLabel, sponsorshipCreatorAssignee } from './slack.js';
import { ownerThreadRoute } from './youtube-owner-channel-run.js';
import { checkCommentPresence, presenceConfig } from './comment-presence.js';
import { estimateApifyUsd } from './cost.js';

const CHANNEL = 'C0BHD9S69JA';
const DAY_MS = 24 * 3600_000;
const KST_MS = 9 * 3600_000;
const SLOT_HOURS = new Set([9, 14, 18]);
const SLACK_TS = /^\d{10,}\.\d{6}$/;

export function reviewSlot(now) {
  const date = new Date(now + KST_MS);
  const hour = date.getUTCHours();
  if (!SLOT_HOURS.has(hour)) return null;
  const day = date.toISOString().slice(0, 10);
  const time = `${String(hour).padStart(2, '0')}:00`;
  return { day, time, runKey: `comment-review-digest:${day}:${time}` };
}

function clean(v) { return String(v ?? '').trim(); }
function escape(v) { return clean(v).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;'); }
function dbHeaders(config, extra) {
  return { apikey: config.supabaseKey, Authorization: `Bearer ${config.supabaseKey}`, ...extra };
}

export async function loadDigestRows(config, now, fetchImpl = fetch) {
  const rows = new Map();
  for (let offset = 0; ; offset += 1000) {
    const url = new URL(`${config.supabaseUrl}/rest/v1/negative_comment_alerts`);
    url.searchParams.set('select', 'id,platform,source,product_name,channel_category,channel_name,post_url,comment_id,alerted_at,hidden_confirmed,review_decision,slack_channel_id,slack_ts');
    url.searchParams.set('slack_channel_id', `eq.${CHANNEL}`);
    url.searchParams.set('hidden_confirmed', 'eq.false');
    url.searchParams.set('or', '(review_decision.is.null,review_decision.in.("",hide,hold,manual_hide_required,manual_required))');
    url.searchParams.append('alerted_at', `gte.${new Date(now - DAY_MS).toISOString()}`);
    url.searchParams.append('alerted_at', `lte.${new Date(now).toISOString()}`);
    url.searchParams.set('order', 'alerted_at.desc,id.desc');
    url.searchParams.set('limit', '1000');
    url.searchParams.set('offset', String(offset));
    const res = await fetchImpl(url, { headers: dbHeaders(config), signal: AbortSignal.timeout(15_000) });
    if (!res.ok) throw new Error(`댓글관리 조회 실패 (${res.status})`);
    const page = await res.json();
    if (!Array.isArray(page)) throw new Error('댓글관리 조회 응답 형식 불일치');
    for (const row of page) {
      if (clean(row.channel_category) && !isHiddenConfirmed(row)
        && (isUnresolvedModeration(row) || clean(row.review_decision) === 'manual_required')) rows.set(row.id, row);
    }
    if (page.length < 1000) return [...rows.values()];
  }
}

function itemLink(row) {
  try {
    const url = new URL(commentDeepLink(row.post_url, row.platform, row.comment_id));
    if (url.protocol !== 'https:' || url.username || url.password) return '';
    if (row.comment_id && /^(?:www\.|m\.)?youtube\.com$/.test(url.hostname)) url.searchParams.set('lc', row.comment_id);
    return escape(url.toString().replaceAll('|', '%7C'));
  } catch { return ''; }
}

const STATUS = { hold: '보류', hide: '숨김 미확인', manual_hide_required: '수동 처리 필요', manual_required: '수동 처리 필요' };

function targetFromRow(row) {
  return {
    productName: row.product_name, channelCategory: row.channel_category,
    channelName: row.channel_name, source: row.source, platform: row.platform,
  };
}

export function buildDigestText(config, slot, rows, maxDetails = 25) {
  const groups = new Map();
  for (const row of rows) {
    const target = targetFromRow(row);
    const group = productGroup(target.productName);
    const route = ownerThreadRoute(target, config.slackAssignees);
    const assignee = (group !== 'jd' && group !== 'bb' && sponsorshipCreatorAssignee(target, config.slackAssignees.sponsorshipCreators))
      || route.assignee || config.slackAssignees.other || '';
    if (!groups.has(assignee)) groups.set(assignee, []);
    groups.get(assignee).push({ row, label: productLabel(group), category: route.category });
  }
  const lines = [
    `:rotating_light: *부정댓글 관리 ${slot.time} 회차* · ${slot.day} · *${rows.length}건*`,
    '최근 24시간에 잡힌 미처리 댓글입니다. 게시물에서 확인하고 기존 카드에 처리 결과를 남겨 주세요.',
  ];
  const lists = [...groups.entries()];
  // 물량이 많아도 담당자별 건수는 모두 노출하고, 링크는 담당자마다 공평하게 배분한다.
  const details = new Map(lists.map(([id]) => [id, 0]));
  let shown = 0;
  for (let i = 0; shown < maxDetails && i < rows.length; i++) {
    for (const [id, items] of lists) {
      if (shown === maxDetails) break;
      if (i < items.length) { details.set(id, i + 1); shown++; }
    }
  }
  for (const [id, items] of lists) {
    lines.push('', `${/^U[A-Z0-9]+$/.test(id) ? `<@${id}>` : '담당 미지정'} · *${items.length}건*`);
    const count = details.get(id);
    for (const { row, label, category } of items.slice(0, count)) {
      const link = itemLink(row);
      const status = STATUS[clean(row.review_decision)] || '미결';
      lines.push(`• [${escape(label)}] ${escape(category)} · ${link ? `<${link}|게시물 열기>` : '게시물 링크 없음'} · 댓글 ID: ${escape(row.comment_id) || '미기록'} · ${status}`);
    }
    if (items.length > count) lines.push(`• 외 ${items.length - count}건 — 기존 알림 카드 확인`);
  }
  return lines.join('\n');
}

// 원래 알림 날짜×상품×카테고리로 기록된 부모만 사용한다. 전날 건은 전날 스레드에 남긴다.
// ensureDailyThread(새 스레드 생성)나 최상위 채널 게시 폴백은 사용하지 않는다.
export async function planDigestThreads(config, rows, fetchImpl = fetch) {
  const byScope = new Map();
  const threads = new Map();
  let skippedNoThread = 0;
  for (const row of rows) {
    const stamp = Date.parse(row.alerted_at || '');
    if (!Number.isFinite(stamp)) { skippedNoThread++; continue; }
    const day = new Date(stamp + KST_MS).toISOString().slice(0, 10);
    const { scopeKey } = ownerThreadRoute(targetFromRow(row), config.slackAssignees);
    const key = `${day}|${scopeKey}`;
    if (!byScope.has(key)) {
      const url = new URL(`${config.supabaseUrl}/rest/v1/alert_threads`);
      url.search = new URLSearchParams({ select: 'slack_ts', kst_date: `eq.${day}`,
        channel_category: `eq.${scopeKey}`, slack_channel_id: `eq.${CHANNEL}`, limit: '1' });
      const res = await fetchImpl(url, { headers: dbHeaders(config), signal: AbortSignal.timeout(15_000) });
      if (!res.ok) throw new Error(`댓글관리 기존 스레드 조회 실패 (${res.status})`);
      const ts = clean((await res.json())?.[0]?.slack_ts);
      byScope.set(key, SLACK_TS.test(ts) ? ts : '');
    }
    const ts = byScope.get(key);
    if (!ts) { skippedNoThread++; continue; }
    if (!threads.has(ts)) threads.set(ts, []);
    threads.get(ts).push(row);
  }
  return { threads, skippedNoThread };
}

async function legacySlotClaimExists(config, runKey, fetchImpl) {
  const url = new URL(`${config.supabaseUrl}/rest/v1/cost_usage_ledger`);
  url.search = new URLSearchParams({ select: 'run_key', run_key: `eq.${runKey}`, limit: '1' });
  const response = await fetchImpl(url, { headers: dbHeaders(config), signal: AbortSignal.timeout(15_000) });
  if (!response.ok) throw new Error(`이전 댓글관리 회차 원장 조회 실패 (${response.status})`);
  return (await response.json()).length > 0;
}

async function postDigestReply(config, slot, threadTs, rows, fetchImpl) {
  if (!SLACK_TS.test(threadTs)) throw new Error('댓글관리 기존 스레드 ID가 필요합니다');
  const text = buildDigestText(config, slot, rows);
  const ledger = new URL(`${config.supabaseUrl}/rest/v1/cost_usage_ledger`);
  ledger.searchParams.set('on_conflict', 'run_key');
  const runKey = `${slot.runKey}:thread:${threadTs}`;
  const claim = await fetchImpl(ledger, {
    method: 'POST', signal: AbortSignal.timeout(15_000),
    headers: dbHeaders(config, { 'Content-Type': 'application/json', Prefer: 'resolution=ignore-duplicates,return=representation' }),
    body: JSON.stringify({ run_key: runKey, kst_date: slot.day, apify_usd: 0, anthropic_usd: 0 }),
  });
  if (!claim.ok) throw new Error(`댓글관리 스레드 회차 원장 실패 (${claim.status})`);
  if (!(await claim.json()).length) return { status: 'already-sent' };
  const res = await fetchImpl('https://slack.com/api/chat.postMessage', {
    method: 'POST', signal: AbortSignal.timeout(15_000),
    headers: { Authorization: `Bearer ${config.slackBotToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ channel: CHANNEL, thread_ts: threadTs, reply_broadcast: false, text, unfurl_links: false, unfurl_media: false }),
  });
  const payload = await res.json();
  if (!res.ok || !payload.ok || !payload.ts) {
    // 성공 여부가 불명확한 응답은 선점을 유지해 같은 스레드에 두 번 올라가는 것을 막는다.
    if (res.ok && payload.ok === false) {
      ledger.search = '';
      ledger.searchParams.set('run_key', `eq.${runKey}`);
      const release = await fetchImpl(ledger, { method: 'DELETE', headers: dbHeaders(config), signal: AbortSignal.timeout(15_000) });
      if (!release.ok) throw new Error(`Slack 발송 거부 후 스레드 원장 해제 실패 (${release.status})`);
      if (['thread_not_found', 'message_not_found'].includes(payload.error)) return { status: 'no-existing-thread' };
    }
    throw new Error(`댓글관리 Slack 스레드 발송 실패 (${clean(payload.error).match(/^[a-z0-9_]+$/)?.[0] || res.status})`);
  }
  return { status: 'sent', threadTs, ts: payload.ts, count: rows.length };
}

// 이미 공개로 보이지 않는 댓글은 리마인드하지 않고 자동으로 처리 완료한다(12-03 사용자 요청).
// DB는 [✅ 완료]와 같은 complete로 기록하되 처리자를 auto:comment_gone으로 남겨 사람 처리와 구분한다.
// 카드는 지우지 않고 버튼만 걷어 '자동 처리' 표시를 남긴다(처리 이력 보존, 오판 시 확인 가능).
export async function resolveGoneRows(config, gone, now, fetchImpl = fetch) {
  const summary = { resolved: 0, cardsUpdated: 0, failed: 0 };
  const kstTime = new Date(now + KST_MS).toISOString().slice(5, 16).replace('T', ' ');
  for (const { row, reason } of gone) {
    const url = new URL(`${config.supabaseUrl}/rest/v1/negative_comment_alerts`);
    url.searchParams.set('id', `eq.${row.id}`);
    const res = await fetchImpl(url, {
      method: 'PATCH', signal: AbortSignal.timeout(15_000),
      headers: dbHeaders(config, { 'Content-Type': 'application/json', Prefer: 'return=minimal' }),
      body: JSON.stringify({ review_decision: 'complete', reviewed_by: 'auto:comment_gone', reviewed_at: new Date(now).toISOString() }),
    }).catch(() => null);
    if (!res?.ok) { summary.failed += 1; continue; }
    summary.resolved += 1;
    const channel = clean(row.slack_channel_id) || CHANNEL;
    const ts = clean(row.slack_ts);
    if (!ts) continue;
    try {
      const q = new URL('https://slack.com/api/conversations.replies');
      q.searchParams.set('channel', channel); q.searchParams.set('ts', ts);
      q.searchParams.set('oldest', ts); q.searchParams.set('latest', ts); q.searchParams.set('inclusive', 'true'); q.searchParams.set('limit', '2');
      const found = await (await fetchImpl(q, { headers: { Authorization: `Bearer ${config.slackBotToken}` }, signal: AbortSignal.timeout(15_000) })).json();
      const message = found.ok ? (found.messages || []).find((m) => m.ts === ts) : null;
      if (!message) continue; // 카드가 이미 지워졌으면 DB 기록만으로 충분
      const note = reason === 'post_has_no_public_comments' ? '게시물에 공개 댓글이 없음' : '게시물 댓글 목록에 없음';
      const blocks = (message.blocks || []).filter((b) => b.type !== 'actions');
      blocks.push({ type: 'context', elements: [{ type: 'mrkdwn', text: `*🗑️ 자동 처리 완료* · 댓글이 이미 지워졌거나 숨겨져 공개로 보이지 않습니다(${note}, ${kstTime} 확인)` }] });
      const upd = await (await fetchImpl('https://slack.com/api/chat.update', {
        method: 'POST', signal: AbortSignal.timeout(15_000),
        headers: { Authorization: `Bearer ${config.slackBotToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ channel, ts, text: message.text || '자동 처리 완료', blocks }),
      })).json();
      if (upd.ok) summary.cardsUpdated += 1;
    } catch { /* 카드 표시는 best-effort, DB 처리 완료가 정본 */ }
  }
  return summary;
}

// 리마인드 대상 중 공개로 남아 있는지 확인 가능한 것(인스타·틱톡 일반 댓글)을 확인해 사라진 건을 가른다.
export async function splitByPresence(rows, presence, fetchImpl, runner) {
  if (!presence || !rows.length) return { keep: rows, gone: [], usage: {}, checked: 0 };
  const { verdicts, usage } = await checkCommentPresence(rows, presence, fetchImpl, runner);
  const keep = []; const gone = [];
  let checked = 0;
  for (const row of rows) {
    const v = verdicts.get(row.id);
    if (v && v.state !== 'unknown') checked += 1;
    if (v?.state === 'gone') gone.push({ row, reason: v.reason }); else keep.push(row);
  }
  return { keep, gone, usage, checked };
}

export async function runCommentReviewDigest({ config, now = Date.now(), dryRun = true, fetchImpl = fetch, presence = null, presenceRunner, resolveGone = false }) {
  const slot = reviewSlot(now);
  if (!slot && !dryRun) return { status: 'outside-slot' };
  const loaded = await loadDigestRows(config, now, fetchImpl);
  const split = await splitByPresence(loaded, presence, fetchImpl, presenceRunner);
  const presenceSummary = { checked: split.checked, gone: split.gone.length, apifyUsd: Number(estimateApifyUsd(split.usage).toFixed(4)) };
  if (dryRun) {
    const { threads, skippedNoThread } = await planDigestThreads(config, split.keep, fetchImpl);
    const base = { status: 'dry-run', count: loaded.length, slot: slot?.time || null, threads: threads.size, skippedNoThread };
    if (!presence) return base;
    return { ...base, remind: split.keep.length, presence: presenceSummary,
      gone: split.gone.map(({ row, reason }) => ({ id: row.id, platform: row.platform, post: row.post_url, reason })) };
  }
  // 정기 발송은 공개 여부만 읽어 알림 대상을 고른다. 자동완료는 별도 명시 실행에서만 허용한다.
  if (resolveGone === true && split.gone.length) {
    presenceSummary.resolve = await resolveGoneRows(config, split.gone, now, fetchImpl);
    if (presenceSummary.apifyUsd > 0 && slot) {
      await fetchImpl(`${config.supabaseUrl}/rest/v1/cost_usage_ledger?on_conflict=run_key`, {
        method: 'POST', headers: dbHeaders(config, { 'Content-Type': 'application/json', Prefer: 'resolution=ignore-duplicates,return=minimal' }),
        body: JSON.stringify({ run_key: `${slot.runKey}:presence`, kst_date: slot.day, apify_usd: presenceSummary.apifyUsd, anthropic_usd: 0 }),
      }).catch(() => {});
    }
  }
  const rows = split.keep;
  if (!rows.length) return { status: 'empty', count: 0, slot: slot.time, presence: presenceSummary };
  // 전환 전에 이 회차를 채널에 이미 보냈다면 같은 회차를 스레드로 다시 보내지 않는다.
  if (await legacySlotClaimExists(config, slot.runKey, fetchImpl)) return { status: 'already-sent', slot: slot.time };
  const plan = await planDigestThreads(config, rows, fetchImpl);
  let { skippedNoThread } = plan;
  let dedupedThreads = 0;
  const replies = [];
  for (const [threadTs, items] of plan.threads) {
    const result = await postDigestReply(config, slot, threadTs, items, fetchImpl);
    if (result.status === 'sent') replies.push(result);
    else if (result.status === 'already-sent') dedupedThreads++;
    else skippedNoThread += items.length;
  }
  return {
    status: replies.length ? 'sent' : dedupedThreads ? 'already-sent' : 'no-existing-thread',
    count: replies.reduce((total, reply) => total + reply.count, 0), slot: slot.time,
    replies, skippedNoThread, dedupedThreads, presence: presenceSummary,
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const send = process.argv.includes('--send');
  // 발송 회차는 항상 존재 확인, 점검(dry-run)은 --check-presence일 때만(Apify 비용).
  const presence = (send || process.argv.includes('--check-presence')) ? presenceConfig() : null;
  const resolveGone = send && process.argv.includes('--resolve-gone');
  runCommentReviewDigest({ config: loadModerationExecutionWatchdogConfig(), dryRun: !send, presence, resolveGone })
    .then((result) => console.log(JSON.stringify(result)))
    .catch((error) => { console.error(error.message); process.exitCode = 1; });
}
