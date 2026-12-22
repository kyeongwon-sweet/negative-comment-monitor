// 소유채널 공개 댓글 매일 재감사(2026-10-30 사용자 승인). '새 기준은 새 댓글에만'(10-12) 때문에 기준을 강화해도
// 이미 판정된 옛 공개 댓글은 계속 공개로 남았다(품절 반박·출연자 비하 등 사람이 손으로 찾아 숨김).
// 이 잡은 소유채널의 현재 공개 댓글 전체를 현재 기준으로 다시 판정하되, **이 잡이 직접 숨기지는 않는다**:
// - 부정 판정은 데일리 스레드에 카드로 올리고 알림행을 review_decision='hold'로 적재한다. 숨김은 pending-hide가 한다:
//   · 강한 모델(정밀 판정)까지 부정(reviewed_by=owner-public-audit-strong) → 다음 숨김 회차에 바로(12-22 사용자 결정)
//   · 그 밖의 부정(reviewed_by=owner-public-audit) → 24시간 동안 사람이 처리하지 않으면(11-03 사용자 결정)
//   · '타 브랜드 언급'·봇이 공개했던 댓글 → 자동으로 숨기지 않음. 회차당 카드 상한이 숨김 상한도 겸한다.
// - 이미 알림행이 있는 댓글(봇·사람이 판정)은 다시 올리지 않는다. 사람이 [승인]/[무시]하면 영구 제외.
// - 분류 캐시는 우회해 현재 기준으로 판정하되 캐시에 쓰지 않는다(정규 감시 경로에 영향 없음).
// 공개 레포라 로그에는 개수·영상ID·댓글ID만 남긴다.
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { appendFileSync } from 'node:fs';
import {
  inferOwnerVideoProduct, loadYouTubeOwnerChannelConfig, ownerChannelTarget, saveOwnerVideoAdProducts, YOUTUBE_OWNER_VIDEO_PRODUCT_OVERRIDES,
} from './youtube-owner-channel.js';
import { DEFAULT_GOOGLE_ADS_API_BASE, DEFAULT_GOOGLE_ADS_API_VERSION } from './youtube-ads.js';
import { loadYouTubeAdCreativeMap, productCodesFromText } from './august-product-restore.js';
import { isKbongText, KBONG_PRODUCT_CODE } from './kbong.js';
import { loadYouTubeOwnerTokens, OWNER_PUBLIC_AUDIT_STRONG_ACTOR, refreshAndVerifyOwner } from './youtube-owner-moderation.js';
import { isHumanReviewOnlyCategory } from './human-review-category.js';
import { ownerThreadRoute } from './youtube-owner-channel-run.js';
import { classifyTargetsBatched, isLlmDeferred } from './hybrid-classify.js';
import { suppressLowConfidenceOwnerRisks } from './youtube-owner-risk.js';
import { commentFingerprint, loadSeenFingerprints } from './dedup.js';
import { classificationCacheFingerprint, computeClassifierHash, lookupCache, storeCache } from './cache.js';
import { createHash } from 'node:crypto';
import { ensureDailyThread } from './threads.js';
import { kstDateKey } from './schedule.js';
import { sendAlert } from './slack.js';
import { assertQuotaHeadroom } from './youtube-quota-meter.js';
import { isPartialServerOverload, recordDeferredClassification } from './llm-health.js';

export const PUBLIC_AUDIT_ACTOR = 'owner-public-audit';
const NO_PRODUCT = '__no_product__';

export function loadPublicAuditConfig(env = process.env, now = Date.now()) {
  const base = loadYouTubeOwnerChannelConfig(env, now);
  const managed = new Set([...(base.managedChannelCategories || []), '소유 youtube', '위성채널']);
  return {
    ...base,
    // 카드에 [숨김] 버튼이 붙도록 소유 YouTube·위성채널을 관리 카테고리로 취급한다(owner OAuth 숨김 경로).
    managedChannelCategories: [...managed],
    publicAuditDryRun: String(env.PUBLIC_AUDIT_DRY_RUN || 'true').toLowerCase() !== 'false',
    // 강한 모델 escalation 예산(24h 200회)은 15분 실시간 정밀판정과 공유한다. 하루 1~2회 대량 재감사가 구글 장애 때
    // 재시도로 이를 다 쓰면(11-05 136→190) 실시간 판정이 막힌다. 재감사는 이 비율까지만 쓰고 넘는 몫은 판정 보류(다음 회차).
    publicAuditEscalationBudgetPercent: Math.max(1, Math.min(100, Number(env.PUBLIC_AUDIT_ESCALATION_BUDGET_PERCENT || 60))),
    publicAuditStaleRecheckMax: Math.max(0, Number(env.PUBLIC_AUDIT_STALE_RECHECK_MAX || 400)),
    publicAuditMaxJudgePerRun: Math.max(1, Number(env.PUBLIC_AUDIT_MAX_JUDGE_PER_RUN || 1200)),
    // 워크플로 제한 30분 중 판정에 쓸 시간(시작부터). 남은 시간에 카드·저장을 마친다.
    publicAuditJudgeDeadlineMinutes: Math.max(1, Number(env.PUBLIC_AUDIT_JUDGE_DEADLINE_MINUTES || 20)),
    // 판정 시간 중 1차가 쓸 수 있는 비율. 나머지는 승격(정밀 판정) 몫.
    publicAuditFirstPassPercent: Math.max(1, Math.min(100, Number(env.PUBLIC_AUDIT_FIRST_PASS_PERCENT || 50))),
    publicAuditMaxCards: Math.max(1, Math.min(200, Number(env.PUBLIC_AUDIT_MAX_CARDS || 30))),
    publicAuditMaxPages: Math.max(1, Math.min(100, Number(env.PUBLIC_AUDIT_MAX_PAGES || 30))),
    publicAuditMaxReplyPages: Math.max(1, Math.min(20, Number(env.PUBLIC_AUDIT_MAX_REPLY_PAGES || 5))),
    googleAdsLookup: googleAdsLookupConfig(env, base),
  };
}

// 광고 영상의 상품은 제목보다 Google Ads 소재명·캠페인명이 정확하다(10-30: 제목엔 '카라멜 1톤…'뿐,
// 캠페인명에 P팝·제과). 상품 라우팅용이라 캠페인명 필터 없이 전 캠페인을 본다.
function googleAdsLookupConfig(env, base) {
  const required = ['GOOGLE_ADS_DEVELOPER_TOKEN', 'GOOGLE_ADS_LOGIN_CUSTOMER_ID', 'GOOGLE_ADS_REFRESH_TOKEN'];
  if (required.some((key) => !String(env[key] || '').trim())) return null;
  const digits = (value) => String(value || '').replace(/\D/g, '');
  return {
    googleAdsApiBase: String(env.GOOGLE_ADS_API_BASE || DEFAULT_GOOGLE_ADS_API_BASE).trim().replace(/\/$/, ''),
    googleAdsApiVersion: String(env.GOOGLE_ADS_API_VERSION || DEFAULT_GOOGLE_ADS_API_VERSION).trim(),
    googleAdsDeveloperToken: String(env.GOOGLE_ADS_DEVELOPER_TOKEN).trim(),
    googleAdsLoginCustomerId: digits(env.GOOGLE_ADS_LOGIN_CUSTOMER_ID),
    googleAdsCustomerIds: String(env.GOOGLE_ADS_CUSTOMER_IDS || '').split(',').map(digits).filter(Boolean),
    googleAdsClientId: base.googleAdsClientId,
    googleAdsClientSecret: base.googleAdsClientSecret,
    googleAdsRefreshToken: String(env.GOOGLE_ADS_REFRESH_TOKEN).trim(),
    youtubeAdsCampaignNameFilter: '',
  };
}

// 소재명·캠페인명에서 상품을 하나로 확정할 수 있을 때만 돌려준다. 이름마다 정확한 상품 코드(JD멜·P팝·P바치 등)를
// 먼저 보고, 없으면 제과·파인트 단어를 본다. 서로 다른 상품이 섞이면 ''(제목 추론으로 넘김 — 추측 배정 금지).
export function productFromAdCreative(creative) {
  const names = [...(creative?.adNames || []), ...(creative?.campaignNames || [])];
  // 크봉 단어가 하나라도 있으면 무조건 크봉(11-25 사용자 지정) — 섞임 판정보다 먼저.
  if (isKbongText(...names)) return KBONG_PRODUCT_CODE;
  const found = new Set();
  for (const value of names) {
    const text = String(value || '');
    const codes = productCodesFromText(text);
    if (codes.length === 1) found.add(codes[0]);
    else if (codes.length > 1) found.add('?');
    else if (/제과|블트하|맛피아|감자스틱/.test(text)) found.add('제과');
    else if (/파인트/.test(text)) found.add('P');
  }
  return found.size === 1 && !found.has('?') ? [...found][0] : '';
}

async function loadAdCreatives(config, fetchImpl, summary) {
  if (!config.googleAdsLookup) {
    summary.errors.push('Google Ads 조회 설정 없음 — 광고 영상 상품을 제목으로만 추정(오배정 위험)');
    return new Map();
  }
  try {
    return (await loadYouTubeAdCreativeMap(config.googleAdsLookup, fetchImpl)).byVideo;
  } catch (error) {
    summary.errors.push(`Google Ads 소재 조회 실패 — 제목으로만 추정: ${String(error.message || error).slice(0, 160)}`);
    return new Map();
  }
}

function sbHeaders(config, extra = {}) {
  return { apikey: config.supabaseKey, Authorization: `Bearer ${config.supabaseKey}`, ...extra };
}

export async function googleGet(config, resource, params, accessToken, fetchImpl) {
  const url = new URL(`${config.youtubeApiBase}/${resource}`);
  for (const [key, value] of Object.entries(params)) if (value !== '' && value != null) url.searchParams.set(key, String(value));
  const response = await fetchImpl(url, { headers: { Authorization: `Bearer ${accessToken}` } });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) {
    const reasons = (payload?.error?.errors || []).map((item) => item.reason).filter(Boolean).join(',');
    throw new Error(`YouTube ${resource} failed (${response.status})${reasons ? `: ${reasons}` : ''}`);
  }
  return payload;
}

export function normalizeAuditComment(comment, videoId, parentId = '') {
  const s = comment?.snippet || {};
  const authorChannelId = typeof s.authorChannelId === 'object' ? s.authorChannelId?.value : s.authorChannelId;
  return {
    id: String(comment?.id || ''),
    platform: 'youtube',
    url: `https://www.youtube.com/watch?v=${encodeURIComponent(videoId)}&lc=${encodeURIComponent(comment?.id || '')}`,
    username: String(s.authorDisplayName || ''),
    authorChannelId: String(authorChannelId || ''),
    authorDisplayName: String(s.authorDisplayName || ''),
    text: String(s.textOriginal ?? s.textDisplay ?? ''),
    timestamp: String(s.publishedAt || s.updatedAt || ''),
    updatedAt: String(s.updatedAt || ''),
    parentId: String(parentId || s.parentId || ''),
  };
}

// 채널 전체 공개 스레드(최상위+답글)를 영상별로 모은다. 채널 본인 댓글은 제외.
export async function listPublicCommentsByVideo(config, channelId, accessToken, fetchImpl) {
  const byVideo = new Map();
  const add = (videoId, comment) => {
    if (!videoId || !comment.id || comment.authorChannelId === channelId) return;
    if (!byVideo.has(videoId)) byVideo.set(videoId, []);
    byVideo.get(videoId).push(comment);
  };
  let pageToken = '';
  let pages = 0;
  do {
    const payload = await googleGet(config, 'commentThreads', {
      part: 'snippet,replies', allThreadsRelatedToChannelId: channelId, maxResults: 100,
      textFormat: 'plainText', order: 'time', pageToken,
    }, accessToken, fetchImpl);
    for (const thread of payload.items || []) {
      const videoId = String(thread?.snippet?.videoId || '');
      const top = thread?.snippet?.topLevelComment;
      add(videoId, normalizeAuditComment(top, videoId));
      const embedded = thread?.replies?.comments || [];
      const total = Number(thread?.snippet?.totalReplyCount || 0);
      if (total > embedded.length) {
        let replyToken = '';
        for (let page = 0; page < config.publicAuditMaxReplyPages; page += 1) {
          const replies = await googleGet(config, 'comments', {
            part: 'id,snippet', parentId: top?.id, maxResults: 100, textFormat: 'plainText', pageToken: replyToken,
          }, accessToken, fetchImpl);
          for (const reply of replies.items || []) add(videoId, normalizeAuditComment(reply, videoId, top?.id));
          replyToken = String(replies.nextPageToken || '');
          if (!replyToken) break;
        }
      } else {
        for (const reply of embedded) add(videoId, normalizeAuditComment(reply, videoId, top?.id));
      }
    }
    pageToken = String(payload.nextPageToken || '');
    pages += 1;
  } while (pageToken && pages < config.publicAuditMaxPages);
  return { byVideo, truncated: Boolean(pageToken) };
}

export async function loadVideoTitles(config, fetchImpl) {
  const titles = new Map();
  for (let offset = 0; ; offset += 1000) {
    const response = await fetchImpl(
      `${config.supabaseUrl}/rest/v1/youtube_owner_video_state?select=video_id,video_title&order=video_id.asc&offset=${offset}&limit=1000`,
      { headers: sbHeaders(config) },
    );
    if (!response.ok) throw new Error(`youtube_owner_video_state read failed (${response.status})`);
    const rows = await response.json();
    for (const row of rows) titles.set(String(row.video_id), String(row.video_title || ''));
    if (rows.length < 1000) break;
  }
  return titles;
}

async function seenFingerprints(config, fingerprints, fetchImpl) {
  const seen = new Set();
  for (let i = 0; i < fingerprints.length; i += 50) {
    for (const fp of await loadSeenFingerprints(config, fingerprints.slice(i, i + 50), fetchImpl)) seen.add(fp);
  }
  return seen;
}

// 승인 봇(held-review)이 한 번 공개한 댓글은 유튜브 API로 다시 숨겨지지 않는다(11-04~05, 11-18 재현).
// 재감사가 그런 댓글을 부정으로 잡으면 24시간 뒤 자동 숨김을 헛시도하고 운영 경고로 새지 않게, 처음부터
// 사람 몫(manual_required)으로 적재하고 카드에 '지울지 판단' 안내를 단다(11-18 사용자: 담당자에게 물어보기).
export const BOT_PUBLISHED_DECISION = 'manual_required';
const HELD_REVIEW_LEDGER_PREFIX = 'held-review:';

// 12-18: 먹는김에 옛 댓글 ~3,400개가 하루 새 공개로 바뀌었다(봇·AI 작업 아님, 원인 미상). 그중 봇이 이미 숨겼던
// 댓글이 섞이면 재감사는 '이미 판정함'으로 건너뛰어 아무도 모른다 → 공개 목록에서 '숨김 확인된' 댓글을 직접 찾는다.
// 공개로 돌아온 댓글은 API로 다시 숨겨지지 않으므로(위 주석) 사람이 스튜디오에서 지워야 한다 → 경고로 드러낸다.
export async function loadHiddenConfirmedIds(config, ids, fetchImpl) {
  return new Set((await loadHiddenConfirmedRows(config, ids, fetchImpl)).map((row) => String(row.comment_id)));
}

export async function loadHiddenConfirmedRows(config, ids, fetchImpl) {
  const found = new Map();
  const unique = [...new Set(ids.map(String).filter(Boolean))];
  for (let i = 0; i < unique.length; i += 50) {
    const list = unique.slice(i, i + 50).map((id) => `"${id.replace(/"/g, '')}"`).join(',');
    const response = await fetchImpl(
      `${config.supabaseUrl}/rest/v1/negative_comment_alerts?select=comment_id,comment_text&platform=eq.youtube&hidden_confirmed=eq.true&comment_id=${encodeURIComponent(`in.(${list})`)}`,
      { headers: sbHeaders(config) },
    );
    if (!response.ok) throw new Error(`숨김 확인 댓글 조회 실패(${response.status})`);
    for (const row of await response.json()) if (!found.has(String(row.comment_id))) found.set(String(row.comment_id), row);
  }
  return [...found.values()];
}

// 다시 공개된 '봇 숨김' 댓글은 담당자에게 링크로 한 번만 알린다(매 회차 실패로 세면 다른 장애를 가린다).
const REPUBLISHED_NOTICE_PREFIX = 'republished-notice:';
async function loadNoticedRepublished(config, ids, fetchImpl) {
  const found = new Set();
  for (let i = 0; i < ids.length; i += 50) {
    const keys = ids.slice(i, i + 50).map((id) => `"${REPUBLISHED_NOTICE_PREFIX}${String(id).replace(/"/g, '')}"`).join(',');
    const response = await fetchImpl(`${config.supabaseUrl}/rest/v1/cost_usage_ledger?select=run_key&run_key=${encodeURIComponent(`in.(${keys})`)}`, { headers: sbHeaders(config) });
    if (!response.ok) throw new Error(`재공개 알림 원장 조회 실패(${response.status})`);
    for (const row of await response.json()) found.add(String(row.run_key).slice(REPUBLISHED_NOTICE_PREFIX.length));
  }
  return found;
}

export function republishedNoticeText(label, assignee, items) {
  const lines = items.slice(0, 30).map(({ target, row }) => `• <${target.url}&lc=${row.comment_id}|${target.youtubeVideoId || '영상'}> — ${String(row.comment_text || '').replace(/\s+/g, ' ').slice(0, 60)}`);
  return `:warning: *[${label}] 봇이 숨겼던 댓글 ${items.length}개가 다시 공개됨*${assignee ? ` <@${assignee}>` : ''}\n`
    + '봇이나 사람이 한 작업이 아니라 YouTube 쪽에서 다시 보이게 된 것으로 보입니다. 한 번 공개된 댓글은 봇이 다시 숨길 수 없어요.\n'
    + '스튜디오에서 아래 댓글을 직접 삭제해 주세요(삭제는 되돌릴 수 없음). 남겨도 되는 댓글이면 그대로 두셔도 됩니다.\n'
    + lines.join('\n') + (items.length > 30 ? `\n…외 ${items.length - 30}개` : '');
}

export async function loadBotPublishedIds(config, ids, fetchImpl) {
  const found = new Set();
  const unique = [...new Set(ids.map(String).filter(Boolean))];
  for (let i = 0; i < unique.length; i += 50) {
    const keys = unique.slice(i, i + 50).map((id) => `"${HELD_REVIEW_LEDGER_PREFIX}${id.replace(/"/g, '')}"`).join(',');
    const response = await fetchImpl(
      `${config.supabaseUrl}/rest/v1/cost_usage_ledger?select=run_key&run_key=${encodeURIComponent(`in.(${keys})`)}`,
      { headers: sbHeaders(config) },
    );
    if (!response.ok) throw new Error(`승인 봇 원장 조회 실패(${response.status})`);
    for (const row of await response.json()) found.add(String(row.run_key).slice(HELD_REVIEW_LEDGER_PREFIX.length));
  }
  return found;
}

// 'hold'로 적재해 15분 자동숨김(pending-hide)에서 빠지게 한다. 사람이 [숨김]을 눌러야 decision=hide.
// 봇이 공개했던 댓글은 decision=manual_required(24시간 자동 숨김 대상도 아님).
export function auditAlertRow(config, target, comment, fingerprint, slackTs, classifierHash, nowIso, { botPublished = false, strongConfirmed = false } = {}) {
  return {
    fingerprint,
    platform: 'youtube',
    post_url: String(target.url || ''),
    comment_id: String(comment.id || '') || null,
    comment_text: String(comment.text || ''),
    slack_channel_id: String(config.slackChannelId || ''),
    slack_ts: String(slackTs || '') || null,
    classifier_hash: classifierHash || null,
    source: null,
    category: String(comment.risk?.category || '') || null,
    reason: String(comment.risk?.reason || '') || null,
    product_name: String(target.productName || '') || null,
    channel_category: String(target.channelCategory || '') || null,
    channel_name: String(target.channelName || '') || null,
    comment_timestamp: String(comment.timestamp || '') || null,
    author_channel_id: String(comment.authorChannelId || '') || null,
    author_display_name: String(comment.authorDisplayName || comment.username || '') || null,
    review_decision: botPublished ? BOT_PUBLISHED_DECISION : 'hold',
    reviewed_by: strongConfirmed && !botPublished ? OWNER_PUBLIC_AUDIT_STRONG_ACTOR : PUBLIC_AUDIT_ACTOR,
    reviewed_at: nowIso,
  };
}

async function insertAuditAlert(config, row, fetchImpl) {
  const response = await fetchImpl(`${config.supabaseUrl}/rest/v1/negative_comment_alerts?on_conflict=fingerprint`, {
    method: 'POST',
    headers: sbHeaders(config, { 'Content-Type': 'application/json', Prefer: 'resolution=ignore-duplicates,return=minimal' }),
    body: JSON.stringify(row),
  });
  if (!response.ok) throw new Error(`재감사 알림행 적재 실패(${response.status}): ${(await response.text()).slice(0, 160)}`);
}

// 재감사가 올린 카드 중 아직 사람이 처리하지 않은(hold) 댓글 ID.
async function loadOpenAuditCardIds(config, fetchImpl) {
  const ids = new Set();
  for (let offset = 0; ; offset += 1000) {
    const url = `${config.supabaseUrl}/rest/v1/negative_comment_alerts?select=comment_id`
      + `&reviewed_by=in.(${PUBLIC_AUDIT_ACTOR},${OWNER_PUBLIC_AUDIT_STRONG_ACTOR})&review_decision=in.(hold,${BOT_PUBLISHED_DECISION})&order=id.asc&offset=${offset}&limit=1000`;
    const response = await fetchImpl(url, { headers: sbHeaders(config) });
    if (!response.ok) throw new Error(`negative_comment_alerts read failed (${response.status})`);
    const rows = await response.json();
    for (const row of rows) if (row.comment_id) ids.add(String(row.comment_id));
    if (rows.length < 1000) break;
  }
  return ids;
}

// 재감사 판정 기록은 운영 분류 캐시와 지문 공간을 분리한다(15분 감시의 이월 캐시에 섞이지 않게).
// final=이 정책으로 판정 끝(다음 회차 건너뜀), pending=1차만 끝(다음 회차 강한 모델 승격만).
function auditKey(target, comment) {
  return classificationCacheFingerprint(target, comment);
}
function auditFingerprint(kind, key) {
  return createHash('sha256').update(`owner-public-audit-${kind}-v1|${key}`).digest('hex');
}

// 정밀 판정(강한 모델)이 부정으로 확인했을 때 hybrid-classify가 붙이는 엔진 이름.
const STRONG_ENGINE = 'llm-strong-owned';

export async function loadAuditVerdicts(config, entries, classifierHash, fetchImpl = fetch) {
  const final = new Set();
  const stale = new Set();
  const pending = new Map();
  const confirmed = new Map();
  if (!classifierHash) return { final, stale, pending, confirmed };
  const items = [];
  for (const entry of entries) {
    for (const comment of entry.comments) {
      const key = auditKey(entry.target, comment);
      items.push({ index: `final|${key}`, fingerprint: auditFingerprint('final', key) });
      items.push({ index: `pending|${key}`, fingerprint: auditFingerprint('pending', key) });
      items.push({ index: `confirmed|${key}`, fingerprint: auditFingerprint('confirmed', key) });
      items.push({ index: `strong|${key}`, fingerprint: auditFingerprint('strong', key) });
    }
  }
  // 같은 정책(해시) 판정만 final. 지난 정책 판정은 stale(회차당 상한만큼 다시 봄). 1차만 끝난 pending은
  // 정책과 무관하게 재사용한다 — 강한 모델 승격이 현재 정책으로 다시 판정하기 때문.
  const hits = await lookupCache({ ...config, classificationCacheCarryForward: true }, items, classifierHash, fetchImpl);
  for (const [index, hit] of hits) {
    const [kind, key] = String(index).split('|');
    if (kind === 'final') (hit.carriedFromHash ? stale : final).add(key);
    else if (kind === 'confirmed' || kind === 'strong') {
      if (hit.carriedFromHash || (kind === 'confirmed' && confirmed.has(key))) continue;
      confirmed.set(key, {
        alert: true, category: hit.category, reason: hit.reason, priority: hit.priority,
        engine: kind === 'strong' ? STRONG_ENGINE : 'audit-confirmed',
      });
    } else pending.set(key, { alert: hit.alert === true, category: hit.category, reason: hit.reason, priority: hit.priority });
  }
  for (const key of final) { pending.delete(key); stale.delete(key); }
  for (const key of pending.keys()) stale.delete(key);
  return { final, stale, pending, confirmed };
}

export async function storeAuditVerdicts(config, rows, classifierHash, fetchImpl = fetch) {
  if (!classifierHash || !rows.length) return 0;
  return storeCache(config, rows.map((row) => ({
    fingerprint: auditFingerprint(row.kind, auditKey(row.target, row.comment)),
    result: row.result,
  })), classifierHash, fetchImpl);
}

export function publicAuditClassifyConfig(config) {
  const shared = Math.max(1, Math.floor(Number(config.geminiEscalationRollingRequestBudget || 200)));
  const percent = Math.max(1, Math.min(100, Number(config.publicAuditEscalationBudgetPercent || 60)));
  return { ...config, classificationCacheReadOnly: true, geminiEscalationRollingRequestBudget: Math.max(1, Math.floor(shared * percent / 100)) };
}

// 이번 회차에 '진전이 막힌' 판정 수. 예산·서버 과부하 보류, 또는 승격할 댓글이 있는데 하나도 못 본 경우를 센다.
// 회차 상한·마감으로 나눠 보는 것은 승격이 조금이라도 진행됐으면 정상이라 세지 않는다.
export function judgingBacklog(summary = {}, stats = {}) {
  const skipped = Number(stats.ownedEscalationSkipped || 0);
  const starved = skipped > 0 && !Number(stats.ownedEscalationChecked || 0) ? skipped : 0;
  return Math.max(Number(summary.budgetDeferred || 0), Number(summary.overloadDeferred || 0), starved);
}

export async function runPublicAudit(config, fetchImpl = fetch, now = Date.now(), classifier = undefined, options = {}) {
  const startedAt = Date.now();
  const summary = {
    dryRun: config.publicAuditDryRun, channels: [], videos: 0, publicComments: 0, alreadyJudged: 0,
    reviewed: 0, flagged: 0, deferred: 0, cardsPosted: 0, cardsCapped: 0,
    // 상품 결정 근거별 영상 수·상품별 판정 수. 카드 올리기 전(dry-run)에 담당자 배정이 맞는지 사람이 볼 수 있게.
    productSources: { override: 0, ad: 0, title: 0, fallback: 0 }, flaggedByProduct: {}, errors: [],
  };
  const titles = await loadVideoTitles(config, fetchImpl);
  const adCreatives = await (options.loadAdCreatives || loadAdCreatives)(config, fetchImpl, summary);
  // 15분 감시·보류 요약·과부하 카드도 같은 상품으로 담당을 고르도록 '영상→광고 상품'을 저장한다(12-18 크봉 오배정).
  try {
    const adProducts = {};
    for (const [videoId, creative] of adCreatives) { const p = productFromAdCreative(creative); if (p) adProducts[videoId] = p; }
    summary.adProductsSaved = await saveOwnerVideoAdProducts(config, adProducts, fetchImpl, now);
  } catch (error) {
    summary.errors.push(`광고 상품 목록 저장 실패: ${String(error.message || error).slice(0, 120)}`);
  }
  const tokens = new Map((await loadYouTubeOwnerTokens(config, fetchImpl)).map((o) => [o.channelId, o]));
  const entries = [];
  for (const channel of config.youtubeOwnerChannels) {
    const owner = tokens.get(channel.channelId);
    const row = { channelId: channel.channelId, videos: 0, comments: 0, truncated: false };
    summary.channels.push(row);
    if (!owner) { row.error = 'owner token 없음'; continue; }
    try {
      const accessToken = await refreshAndVerifyOwner(config, owner, fetchImpl);
      const info = await googleGet(config, 'channels', { part: 'snippet', id: channel.channelId, maxResults: 1 }, accessToken, fetchImpl);
      const channelName = String(info?.items?.[0]?.snippet?.title || channel.name || channel.channelId);
      const { byVideo, truncated } = await listPublicCommentsByVideo(config, channel.channelId, accessToken, fetchImpl);
      row.truncated = truncated;
      // 상태표에 없는 옛 영상·새 광고 영상은 제목이 비어 상품 추론이 JD 폴백으로 샌다(10-30 오배정 11장).
      // 공개 댓글이 있는 영상만 videos.list로 제목을 채운다(50개당 1유닛).
      const missing = [...byVideo.keys()].filter((id) => !titles.get(id));
      for (let i = 0; i < missing.length; i += 50) {
        const info = await googleGet(config, 'videos', { part: 'snippet', id: missing.slice(i, i + 50).join(','), maxResults: 50 }, accessToken, fetchImpl);
        for (const item of info.items || []) titles.set(String(item.id), String(item.snippet?.title || ''));
      }
      for (const [videoId, comments] of byVideo) {
        const video = { id: videoId, snippet: { title: titles.get(videoId) || '' }, statistics: { commentCount: String(comments.length) } };
        const target = ownerChannelTarget(config, channel, channelName, video, videoId, { current: comments.length, forceReclassify: true });
        const titleProduct = target.productName;
        const adProduct = productFromAdCreative(adCreatives.get(videoId));
        let source = 'title';
        // 제목에 크봉 단어가 있으면 무조건 크봉(11-25) — 광고 소재명 상품보다 우선(제목 판정 유지).
        if (titleProduct === KBONG_PRODUCT_CODE) source = 'title';
        else if (YOUTUBE_OWNER_VIDEO_PRODUCT_OVERRIDES[videoId]) source = 'override';
        else if (adProduct) { target.productName = adProduct; source = 'ad'; }
        else if (inferOwnerVideoProduct(video, NO_PRODUCT) === NO_PRODUCT) source = 'fallback';
        summary.productSources[source] += 1;
        console.error(`[owner-public-audit:route] ${videoId} product=${target.productName} source=${source}`
          + `${source === 'ad' && adProduct !== titleProduct ? ` title_guess=${titleProduct}` : ''}`);
        entries.push({ target, comments });
        row.videos += 1;
        row.comments += comments.length;
      }
    } catch (error) {
      row.error = String(error.message || error);
      summary.errors.push(`${channel.channelId}: ${row.error}`);
    }
  }
  summary.videos = entries.length;
  summary.publicComments = entries.reduce((sum, e) => sum + e.comments.length, 0);

  // 재감사 카드(hold)는 사람이 [숨김]을 눌러야 숨겨진다. 그중 아직 공개 중인 것을 센다
  // ("남은 부정댓글" 질문의 정본: 카드만 있고 실제로는 공개된 댓글).
  try {
    const openIds = await loadOpenAuditCardIds(config, fetchImpl);
    const stillPublic = entries.flatMap((e) => e.comments.map((c) => c.id)).filter((id) => openIds.has(id));
    summary.openAuditCards = openIds.size;
    summary.openAuditCardsStillPublic = stillPublic.length;
    if (stillPublic.length) console.error(`[owner-public-audit:open-still-public] ${stillPublic.join(' ')}`);
  } catch (error) {
    summary.errors.push(`재감사 미처리 카드 공개 여부 확인 실패: ${String(error.message || error).slice(0, 120)}`);
  }

  try {
    const publicIds = entries.flatMap((e) => e.comments.map((c) => c.id));
    const backRows = await loadHiddenConfirmedRows(config, publicIds, fetchImpl);
    summary.hiddenRepublished = backRows.length;
    summary.hiddenRepublishedNotified = 0;
    if (backRows.length) {
      console.error(`[owner-public-audit:hidden-republished] ${backRows.map((r) => r.comment_id).join(' ')}`);
      const targetById = new Map(entries.flatMap((e) => e.comments.map((c) => [String(c.id), e.target])));
      const noticed = config.publicAuditDryRun ? new Set() : await loadNoticedRepublished(config, backRows.map((r) => r.comment_id), fetchImpl);
      const groups = new Map();
      for (const row of backRows) {
        const target = targetById.get(String(row.comment_id));
        if (!target || noticed.has(String(row.comment_id))) continue;
        const route = ownerThreadRoute(target, config.slackAssignees);
        if (!groups.has(route.scopeKey)) groups.set(route.scopeKey, { route, items: [] });
        groups.get(route.scopeKey).items.push({ target, row });
      }
      for (const { route, items } of config.publicAuditDryRun ? [] : groups.values()) {
        const ts = await ensureDailyThread(config, { kstDate: kstDateKey(now), scopeKey: route.scopeKey, productLabel: route.label, category: route.category, assignee: route.assignee }, fetchImpl);
        if (!ts) throw new Error('재공개 알림 스레드 확보 실패');
        const posted = await fetchImpl('https://slack.com/api/chat.postMessage', {
          method: 'POST',
          headers: { authorization: `Bearer ${config.slackBotToken}`, 'content-type': 'application/json; charset=utf-8' },
          body: JSON.stringify({ channel: config.slackChannelId, thread_ts: ts, text: republishedNoticeText(route.label, route.assignee, items), unfurl_links: false }),
        }).then((r) => r.json()).catch(() => ({}));
        if (!posted.ok) throw new Error(`재공개 알림 게시 실패: ${posted.error || 'unknown'}`);
        const ledger = await fetchImpl(`${config.supabaseUrl}/rest/v1/cost_usage_ledger?on_conflict=run_key`, {
          method: 'POST',
          headers: sbHeaders(config, { 'Content-Type': 'application/json', Prefer: 'resolution=ignore-duplicates,return=minimal' }),
          body: JSON.stringify(items.map(({ row }) => ({ run_key: `${REPUBLISHED_NOTICE_PREFIX}${row.comment_id}`, kst_date: kstDateKey(now), apify_usd: 0, anthropic_usd: 0 }))),
        });
        if (!ledger.ok) summary.errors.push(`재공개 알림 기록 실패(${ledger.status}) — 다음 회차에 다시 알릴 수 있음`);
        summary.hiddenRepublishedNotified += items.length;
      }
    }
  } catch (error) {
    summary.errors.push(`숨김 댓글 재공개 확인 실패: ${String(error.message || error).slice(0, 120)}`);
  }

  // 이미 알림행이 있는 댓글(봇·사람 판정)은 다시 판정하지 않는다.
  const fresh = [];
  for (const entry of entries) {
    const fps = entry.comments.map((comment) => commentFingerprint(entry.target, comment));
    const seen = await seenFingerprints(config, fps, fetchImpl);
    const comments = entry.comments.filter((_, i) => !seen.has(fps[i]));
    summary.alreadyJudged += entry.comments.length - comments.length;
    if (comments.length) fresh.push({ target: entry.target, comments });
  }
  let classifierHash = null;
  try { classifierHash = computeClassifierHash(config); } catch { classifierHash = null; }

  // 12-21 효율화: 재감사가 판정을 저장하지 않아 매 회차 공개 댓글 전부(12-20 3,432개)를 1차 LLM부터 다시 돌리고,
  // 강한 모델이 본 150개 결과도 버려 밀린 판정이 영영 줄지 않았다. 같은 정책(분류기 해시)·같은 본문이면
  // 판정은 한 번이면 된다 → 재감사 전용 기록에 남겨 다음 회차엔 건너뛴다. 정책이 바뀌면 해시가 달라져 다시 본다.
  // 재발방지: 기록을 못 읽거나 못 쓰면 조용히 '전부 다시 판정'으로 돌아간다 → 실행 실패로 드러낸다.
  const auditCache = await loadAuditVerdicts({
    ...config,
    onCacheReadError: (why) => summary.errors.push(`재감사 판정 기록 읽기 실패(${why}) — 이번 회차는 전부 다시 판정`),
  }, fresh, classifierHash, fetchImpl);
  summary.auditCached = 0;
  summary.auditPresetReused = 0;
  summary.auditStaleRechecked = 0;
  summary.auditStaleDeferred = 0;
  // 정책(분류기 해시)이 바뀌면 옛 판정은 '지난 정책' 기록이 된다. 한 번에 수천 건을 다시 보면 12-20처럼 하루 몫을
  // 다 쓰므로, 회차당 상한만큼만 1차로 다시 보고 나머지는 다음 회차로 미룬다(며칠에 걸쳐 새 정책으로 수렴).
  const staleMax = Math.max(0, Math.floor(Number(config.publicAuditStaleRecheckMax ?? 400)));
  const toJudge = [];
  const waitingCards = []; // 지난 회차에 부정으로 확정됐지만 카드 상한에 밀린 댓글 → 판정 없이 바로 카드
  for (const entry of fresh) {
    const comments = [];
    for (const comment of entry.comments) {
      const key = auditKey(entry.target, comment);
      const confirmed = auditCache.confirmed.get(key);
      if (confirmed) {
        waitingCards.push({ target: entry.target, comment: { ...comment, risk: { ...confirmed, entity: { matched: true } } } });
        continue;
      }
      if (auditCache.final.has(key)) { summary.auditCached += 1; continue; }
      if (auditCache.stale.has(key)) {
        if (summary.auditStaleRechecked >= staleMax) { summary.auditStaleDeferred += 1; continue; }
        summary.auditStaleRechecked += 1;
        comments.push({ ...comment, auditStaleRecheck: true });
        continue;
      }
      const preset = auditCache.pending.get(key);
      if (preset) summary.auditPresetReused += 1;
      comments.push(preset ? { ...comment, auditPresetResult: preset } : comment);
    }
    if (comments.length) toJudge.push({ target: entry.target, comments });
  }
  // 12-21 재발방지: 판정 대상이 3,400개면 1차 LLM(1.5초 간격)·승격만으로 30분 제한을 넘겨 회차가 취소되고,
  // 취소되면 결과 저장(맨 끝)도 못 해 다음 회차가 또 처음부터 → 영원히 취소된다. 회차당 판정 개수에 상한을 두고
  // 나머지는 다음 회차로 미룬다(저장 덕에 매 회차 줄어든다). 순서: 새 댓글 → 지난 정책 재확인.
  // 12-22: 승격만 남은 댓글(preset)은 1차 LLM을 안 쓰므로 상한에서 뺀다. 상한에 넣고 맨 앞에 뒀더니 회차마다 쌓여
  // 새 댓글 자리를 먹었다(1,200개가 차면 새 댓글을 영영 못 봄). 승격은 예산과 판정 마감이 따로 막는다.
  const judgeMax = Math.max(1, Math.floor(Number(config.publicAuditMaxJudgePerRun ?? 1200)));
  const rank = (comment) => (comment.auditStaleRecheck ? 1 : 0);
  const flatJudge = toJudge.flatMap((entry, e) => entry.comments.map((comment, i) => ({ e, i, comment })))
    .filter((x) => !x.comment.auditPresetResult)
    .sort((a, b) => rank(a.comment) - rank(b.comment) || a.e - b.e || a.i - b.i);
  summary.auditJudgeDeferred = Math.max(0, flatJudge.length - judgeMax);
  if (summary.auditJudgeDeferred) {
    const keep = new Set(flatJudge.slice(0, judgeMax).map((x) => `${x.e}|${x.i}`));
    for (let e = toJudge.length - 1; e >= 0; e -= 1) {
      toJudge[e] = { ...toJudge[e], comments: toJudge[e].comments.filter((comment, i) => comment.auditPresetResult || keep.has(`${e}|${i}`)) };
      if (!toJudge[e].comments.length) toJudge.splice(e, 1);
    }
  }
  summary.reviewed = toJudge.reduce((sum, e) => sum + e.comments.length, 0);
  summary.auditWaitingCards = waitingCards.length;
  if (!toJudge.length && !waitingCards.length) return summary;

  const llmStats = {};
  const deadlineMinutes = Number(config.publicAuditJudgeDeadlineMinutes || 0);
  const judgeStartedAt = Date.now();
  const classifyDeadlineAt = startedAt + deadlineMinutes * 60_000;
  const firstPassShare = Math.max(1, Math.min(100, Number(config.publicAuditFirstPassPercent || 50))) / 100;
  const classifyConfig = {
    ...publicAuditClassifyConfig(config),
    ...(deadlineMinutes > 0 ? {
      classifyDeadlineAt,
      classifyFirstPassDeadlineAt: judgeStartedAt + Math.max(0, classifyDeadlineAt - judgeStartedAt) * firstPassShare,
    } : {}),
  };
  console.error(`[owner-public-audit:stage] judge start comments=${summary.reviewed} cached=${summary.auditCached} preset=${summary.auditPresetReused} deferred_by_cap=${summary.auditJudgeDeferred} elapsed_s=${Math.round((Date.now() - startedAt) / 1000)}`);
  const risksPerEntry = await classifyTargetsBatched(toJudge, classifyConfig, classifier, llmStats, fetchImpl);
  console.error(`[owner-public-audit:stage] judge done elapsed_s=${Math.round((Date.now() - startedAt) / 1000)} deadline_skipped=${(llmStats.deadlineSkippedComments || 0) + (llmStats.deadlineSkippedEscalations || 0)}`);
  const flagged = [...waitingCards];
  const verdictRows = [];
  toJudge.forEach(({ target, comments }, e) => {
    const risks = risksPerEntry[e] || [];
    summary.deferred += risks.filter((risk) => isLlmDeferred(risk)).length;
    const gated = suppressLowConfidenceOwnerRisks(target, comments, risks);
    gated.forEach((risk, i) => {
      const { auditPresetResult, auditStaleRecheck, ...clean } = comments[i];
      if (risk?.alert === true) { flagged.push({ target, comment: { ...clean, risk } }); return; }
      const raw = risks[i];
      if (raw?.escalationPendingResult) { // 1차 부정 + 승격 밀림 → 다음 회차엔 승격만
        verdictRows.push({ kind: 'pending', target, comment: clean, result: raw.escalationPendingResult });
        return;
      }
      if (!raw || isLlmDeferred(raw)) return; // 1차도 못 본 보류는 다음 회차에 다시 판정
      // 1차 LLM만 보고 강한 모델 승격이 예산에 밀린 소유 댓글 → 1차 결과만 남겨 다음 회차엔 승격만 한다.
      const pending = raw.engine === 'llm' && raw.alert !== true && raw.ownedEscalationReviewed !== true
        && target?.ownedChannelBrandHostilityScope === true && auditStaleRecheck !== true;
      verdictRows.push({ kind: pending ? 'pending' : 'final', target, comment: clean, result: raw });
    });
  });
  // 카드 상한을 넘긴 확정 부정은 남겨 둔다. 안 남기면 다음 회차가 같은 댓글에 승격 예산을 또 쓴다(12-22 21건).
  for (const { target, comment } of flagged.slice(Math.max(0, Number(config.publicAuditMaxCards)))) {
    const { risk, ...clean } = comment;
    verdictRows.push({ kind: risk.engine === STRONG_ENGINE ? 'strong' : 'confirmed', target, comment: clean, result: risk });
  }
  if (!config.publicAuditDryRun) {
    summary.auditVerdictsStored = await storeAuditVerdicts(config, verdictRows, classifierHash, fetchImpl);
    if (verdictRows.length && classifierHash && !summary.auditVerdictsStored) {
      summary.errors.push(`재감사 판정 저장 실패(${verdictRows.length}건) — 다음 회차도 전부 다시 판정함`);
    }
  }
  summary.flagged = flagged.length;
  for (const item of flagged) {
    const route = ownerThreadRoute(item.target, config.slackAssignees);
    // 공개 레포 로그라 Slack ID 대신 스레드 범위(상품|분류)와 담당자 유무만 남긴다.
    const key = `${route.scopeKey}${route.assignee ? '' : '(담당자없음)'}`;
    summary.flaggedByProduct[key] = (summary.flaggedByProduct[key] || 0) + 1;
  }
  // 마감으로 미룬 건(다음 회차 재판정)은 장애가 아니라 예정된 보류다. 그만큼 빼고 나머지만 장애 판정에 넘긴다.
  const deadlineDeferred = Math.min(summary.deferred, Number(llmStats.deadlineDeferredComments || 0));
  summary.deadlineDeferred = deadlineDeferred;
  const unplanned = summary.deferred - deadlineDeferred;
  if (unplanned > 0 && isPartialServerOverload(llmStats)) {
    // 12-22: 구글 503으로 일부 묶음만 밀리고 나머지는 판정·저장된 회차. 다음 회차가 다시 보므로 실패로 세지 않고,
    // 계속 밀리는지는 judging_backlog가 센다.
    summary.overloadDeferred = unplanned;
    summary.deferredReason = 'server_overload';
    summary.retryDeferred = summary.deferred;
  } else if (deadlineDeferred) {
    const check = { ...summary, deferred: summary.deferred - deadlineDeferred, errors: summary.errors };
    recordDeferredClassification(check, { ...llmStats, llmDeferredComments: Number(llmStats.llmDeferredComments || 0) - deadlineDeferred });
    if (check.budgetDeferred) { summary.budgetDeferred = check.budgetDeferred; summary.deferredReason = check.deferredReason; }
    summary.retryDeferred = summary.deferred;
  } else {
    recordDeferredClassification(summary, llmStats);
  }
  summary.judgingBacklog = judgingBacklog(summary, llmStats);
  // 보류 원인(1차 LLM 실패 vs 강한 모델 승격 실패 vs 예산)을 로그에서 구분할 수 있게 숫자·사유 코드만 남긴다(공개 레포: 본문 없음).
  summary.llm = Object.fromEntries(Object.entries(llmStats).filter(([, v]) => typeof v === 'number' || typeof v === 'boolean' || (typeof v === 'string' && v.length <= 60)));

  const threads = new Map();
  const nowIso = new Date(now).toISOString();
  // 조회 실패면 카드를 막지 않고 기존 경로(hold)로 둔다 — 최악은 오늘처럼 24시간 뒤 사람에게 넘어가는 것.
  let botPublished = new Set();
  let botPublishedKnown = true;
  if (!config.publicAuditDryRun && flagged.length) {
    try {
      botPublished = await loadBotPublishedIds(config, flagged.map((item) => item.comment.id), fetchImpl);
    } catch (error) {
      botPublishedKnown = false; // 봇이 공개했던 댓글일 수 있으니 바로 숨기지 않고 24시간 경로로 둔다
      summary.errors.push(`승인 봇 공개 여부 확인 실패: ${String(error.message || error).slice(0, 120)}`);
    }
  }
  summary.botPublishedFlagged = 0;
  summary.autoHideQueued = 0;
  for (const item of flagged) {
    if (config.publicAuditDryRun) {
      console.error(`[owner-public-audit:dry-flag] ${item.target.youtubeVideoId} ${item.comment.id} engine=${item.comment.risk.engine || ''} category=${item.comment.risk.category || ''}`);
      continue;
    }
    if (summary.cardsPosted >= config.publicAuditMaxCards) { summary.cardsCapped += 1; continue; }
    const route = ownerThreadRoute(item.target, config.slackAssignees);
    if (!threads.has(route.scopeKey)) {
      threads.set(route.scopeKey, await ensureDailyThread(config, {
        kstDate: kstDateKey(now), scopeKey: route.scopeKey, productLabel: route.label, category: route.category, assignee: route.assignee,
      }, fetchImpl));
    }
    const threadTs = threads.get(route.scopeKey);
    if (!threadTs) throw new Error('재감사 카드 스레드 확보 실패 — 최상위 게시로 폴백하지 않음');
    const isBotPublished = botPublished.has(String(item.comment.id));
    const humanOnly = isHumanReviewOnlyCategory(item.comment.risk.category);
    const strongConfirmed = item.comment.risk.engine === STRONG_ENGINE && botPublishedKnown && !isBotPublished && !humanOnly;
    const prefix = isBotPublished
      ? '[매일 재감사 · 봇이 이미 공개한 댓글이라 봇이 숨길 수 없음 → 지울지 판단해 주세요. 지우려면 스튜디오에서 이 댓글만 삭제(되돌릴 수 없음), 둬도 되면 [승인]]'
      : strongConfirmed ? '[매일 재감사 · 정밀 판정까지 부정 → 봇이 곧 자동으로 숨깁니다]'
        : humanOnly ? '[매일 재감사 · 자동 숨김 안 함, 숨길지 판단해 주세요]'
          : '[매일 재감사 · 24시간 안에 처리하지 않으면 자동으로 숨깁니다]';
    const comment = { ...item.comment, risk: { ...item.comment.risk, reason: `${prefix} ${item.comment.risk.reason || ''}`.trim() } };
    const slack = await sendAlert(config, item.target, comment, fetchImpl, threadTs);
    const fingerprint = commentFingerprint(item.target, comment);
    await insertAuditAlert(config, auditAlertRow(config, item.target, comment, fingerprint, slack.ts, classifierHash, nowIso, { botPublished: isBotPublished, strongConfirmed }), fetchImpl);
    if (isBotPublished) summary.botPublishedFlagged += 1;
    if (strongConfirmed) summary.autoHideQueued += 1;
    summary.cardsPosted += 1;
  }
  return summary;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  // 재감사는 전 소유채널 전체 영상을 읽는다(회당 ~300 unit). 오늘 quota가 85%를 넘었으면 15분 감시·숨김 몫을
  // 지키려고 건너뛴다(11-04 소진 사고). 내일 회차가 같은 댓글을 다시 본다.
  assertQuotaHeadroom(400, { maxRatio: 0.85 })
    .then(() => runPublicAudit(loadPublicAuditConfig()))
    .then((summary) => {
      console.log(JSON.stringify(summary, null, 2));
      // 12-17: 예산 보류는 이제 '예상된 보류'라 degraded로 안 센다. 대신 보류가 여러 회차 계속되면(판정 대기 밀림)
      // 워크플로 다음 단계가 따로 센다 — 의심 댓글이 조용히 계속 공개로 남지 않게.(공개 레포: 숫자만)
      if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `judging_backlog=${Number(summary.judgingBacklog || 0)}\n`);
      if (summary.errors.length) process.exitCode = 2;
    })
    .catch((error) => {
      console.error(`[owner-public-audit] ${error.message}`);
      process.exitCode = 1;
    });
}
