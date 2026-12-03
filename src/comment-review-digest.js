import { pathToFileURL } from 'node:url';
import { loadModerationExecutionWatchdogConfig } from './moderation-execution-watchdog.js';
import { isHiddenConfirmed, isUnresolvedModeration } from './moderation-state.js';
import { commentDeepLink, productGroup, productLabel, sponsorshipCreatorAssignee } from './slack.js';
import { ownerThreadRoute } from './youtube-owner-channel-run.js';

const CHANNEL = 'C0BHD9S69JA';
const DAY_MS = 24 * 3600_000;
const KST_MS = 9 * 3600_000;
const SLOT_HOURS = new Set([9, 14, 18]);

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
    url.searchParams.set('select', 'id,platform,source,product_name,channel_category,channel_name,post_url,comment_id,alerted_at,hidden_confirmed,review_decision');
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

export function buildDigestText(config, slot, rows, maxDetails = 25) {
  const groups = new Map();
  for (const row of rows) {
    const target = {
      productName: row.product_name, channelCategory: row.channel_category,
      channelName: row.channel_name, source: row.source, platform: row.platform,
    };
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

export async function runCommentReviewDigest({ config, now = Date.now(), dryRun = true, fetchImpl = fetch }) {
  const slot = reviewSlot(now);
  if (!slot && !dryRun) return { status: 'outside-slot' };
  const rows = await loadDigestRows(config, now, fetchImpl);
  if (dryRun) return { status: 'dry-run', count: rows.length, slot: slot?.time || null };
  if (!rows.length) return { status: 'empty', count: 0, slot: slot.time };
  const text = buildDigestText(config, slot, rows);
  const ledger = new URL(`${config.supabaseUrl}/rest/v1/cost_usage_ledger`);
  ledger.searchParams.set('on_conflict', 'run_key');
  const claim = await fetchImpl(ledger, {
    method: 'POST', signal: AbortSignal.timeout(15_000),
    headers: dbHeaders(config, { 'Content-Type': 'application/json', Prefer: 'resolution=ignore-duplicates,return=representation' }),
    body: JSON.stringify({ run_key: slot.runKey, kst_date: slot.day, apify_usd: 0, anthropic_usd: 0 }),
  });
  if (!claim.ok) throw new Error(`댓글관리 회차 원장 실패 (${claim.status})`);
  if (!(await claim.json()).length) return { status: 'already-sent', slot: slot.time };
  const res = await fetchImpl('https://slack.com/api/chat.postMessage', {
    method: 'POST', signal: AbortSignal.timeout(15_000),
    headers: { Authorization: `Bearer ${config.slackBotToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ channel: CHANNEL, text, unfurl_links: false, unfurl_media: false }),
  });
  const payload = await res.json();
  if (!res.ok || !payload.ok || !payload.ts) {
    // 성공 여부가 불명확한 응답은 선점을 유지해 같은 회차에 두 번 올라가는 것을 막는다.
    if (res.status >= 200 && res.status < 300 && payload.ok === false) {
      ledger.search = '';
      ledger.searchParams.set('run_key', `eq.${slot.runKey}`);
      const release = await fetchImpl(ledger, { method: 'DELETE', headers: dbHeaders(config), signal: AbortSignal.timeout(15_000) });
      if (!release.ok) throw new Error(`Slack 발송 거부 후 회차 원장 해제 실패 (${release.status})`);
    }
    throw new Error(`댓글관리 Slack 발송 실패 (${clean(payload.error).match(/^[a-z0-9_]+$/)?.[0] || res.status})`);
  }
  return { status: 'sent', count: rows.length, slot: slot.time, ts: payload.ts };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runCommentReviewDigest({ config: loadModerationExecutionWatchdogConfig(), dryRun: !process.argv.includes('--send') })
    .then((result) => console.log(JSON.stringify(result)))
    .catch((error) => { console.error(error.message); process.exitCode = 1; });
}
