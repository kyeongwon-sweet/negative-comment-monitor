import { appendFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { extractPostKey } from './delta.js';
import { kstDateKey } from './schedule.js';
import { refreshGoogleAccessToken } from './youtube-ads.js';
import { syncHiddenYouTubeSlackCards } from './youtube-hidden-slack.js';
import { isHumanReviewOnlyCategory } from './human-review-category.js';

export const YOUTUBE_OWNER_HIDE_CONFIRMATION = 'HIDE_ALL_YOUTUBE_AD_ALERTS';
export const YOUTUBE_OWNER_SINGLE_HIDE_CONFIRMATION = 'HIDE_ONE_YOUTUBE_AD_ALERT';
export const YOUTUBE_OWNER_DEFAULT_MODERATION_STATUS = 'heldForReview';
export const YOUTUBE_OWNER_ALERT_SCOPES = Object.freeze({
  ADS: 'youtube_ads',
  ORGANIC_SATELLITE: 'organic_satellite',
});
const OWNER_TOKEN_PREFIX = 'youtube_owner:';

function wait(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function required(env, name) {
  const value = String(env[name] || '').trim();
  if (!value) throw new Error(`Missing environment variable: ${name}`);
  return value;
}

function positiveInt(value, fallback, max) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0) return fallback;
  return Math.min(max, Math.floor(parsed));
}

export function loadYouTubeOwnerModerationConfig(env = process.env) {
  const dryRun = String(env.YOUTUBE_OWNER_BULK_HIDE_DRY_RUN || 'true').toLowerCase() !== 'false';
  const confirmation = String(env.YOUTUBE_OWNER_BULK_HIDE_CONFIRM || '').trim();
  const alertChannelId = String(env.YOUTUBE_OWNER_ALERT_SLACK_CHANNEL_ID || '').trim();
  const alertMessageTs = String(env.YOUTUBE_OWNER_ALERT_SLACK_TS || '').trim();
  if (Boolean(alertChannelId) !== Boolean(alertMessageTs)) {
    throw new Error('Single YouTube moderation requires both alert Slack channel and timestamp');
  }
  const singleAlert = Boolean(alertChannelId && alertMessageTs);
  const alertScope = String(env.YOUTUBE_OWNER_ALERT_SCOPE || YOUTUBE_OWNER_ALERT_SCOPES.ADS).trim();
  if (!Object.values(YOUTUBE_OWNER_ALERT_SCOPES).includes(alertScope)) {
    throw new Error(`Unsupported YOUTUBE_OWNER_ALERT_SCOPE: ${alertScope}`);
  }
  const expectedConfirmation = singleAlert
    ? YOUTUBE_OWNER_SINGLE_HIDE_CONFIRMATION
    : YOUTUBE_OWNER_HIDE_CONFIRMATION;
  if (!dryRun && confirmation !== expectedConfirmation) {
    throw new Error(`Destructive YouTube moderation requires YOUTUBE_OWNER_BULK_HIDE_CONFIRM=${expectedConfirmation}`);
  }
  const moderationStatus = String(
    env.YOUTUBE_OWNER_MODERATION_STATUS || YOUTUBE_OWNER_DEFAULT_MODERATION_STATUS,
  ).trim();
  if (!['heldForReview', 'rejected'].includes(moderationStatus)) {
    throw new Error(`Unsupported YOUTUBE_OWNER_MODERATION_STATUS: ${moderationStatus}`);
  }
  return {
    googleAdsClientId: required(env, 'GOOGLE_ADS_CLIENT_ID'),
    googleAdsClientSecret: required(env, 'GOOGLE_ADS_CLIENT_SECRET'),
    supabaseUrl: required(env, 'SUPABASE_URL').replace(/\/$/, ''),
    supabaseKey: required(env, 'SUPABASE_SERVICE_ROLE_KEY'),
    youtubeApiBase: String(env.YOUTUBE_API_BASE || 'https://www.googleapis.com/youtube/v3').trim().replace(/\/$/, ''),
    dryRun,
    singleAlert,
    alertChannelId,
    alertMessageTs,
    alertScope,
    moderationStatus,
    batchSize: positiveInt(env.YOUTUBE_OWNER_BULK_HIDE_BATCH_SIZE, 50, 50),
    hideVerificationAttempts: positiveInt(env.YOUTUBE_OWNER_HIDE_VERIFY_ATTEMPTS, 5, 10),
    hideVerificationDelayMs: positiveInt(env.YOUTUBE_OWNER_HIDE_VERIFY_DELAY_MS, 3_000, 30_000),
    actor: String(env.YOUTUBE_OWNER_BULK_HIDE_ACTOR || 'codex-bulk-owner-oauth').trim(),
    slackBotToken: String(env.SLACK_BOT_TOKEN || '').trim(),
    slackUpdateDelayMs: positiveInt(env.YOUTUBE_HIDDEN_SLACK_DELAY_MS, singleAlert ? 1 : 1100, 10_000),
    // 매일 재감사 카드(hold)를 이 시간 동안 아무도 처리하지 않으면 자동 숨김(2026-11-03 사용자 결정 '(가)').
    // 0/미설정 = 끔(재감사 카드는 사람만 숨김). 사람이 누른 결정은 reviewed_by가 바뀌어 대상이 아니다.
    auditAutoHideHours: Math.max(0, Math.min(24 * 30, Number(env.YOUTUBE_OWNER_AUDIT_AUTO_HIDE_HOURS || 0) || 0)),
  };
}

// youtube-owner-public-audit.js의 PUBLIC_AUDIT_ACTOR와 같은 값(순환 import 방지로 여기 둔다).
export const OWNER_PUBLIC_AUDIT_ACTOR = 'owner-public-audit';
// 재감사 카드 중 강한 모델(정밀 판정)까지 부정으로 확인한 것. 기다리지 않고 다음 숨김 회차에 바로 숨긴다(2026-12-22 사용자 결정).
export const OWNER_PUBLIC_AUDIT_STRONG_ACTOR = 'owner-public-audit-strong';

function isAuditHold(alert) {
  return String(alert?.review_decision || '').trim().toLowerCase() === 'hold'
    && [OWNER_PUBLIC_AUDIT_ACTOR, OWNER_PUBLIC_AUDIT_STRONG_ACTOR].includes(String(alert?.reviewed_by || '').trim());
}

// 재감사가 올린 hold 카드이고 사람이 손대지 않은 채, 정밀 판정까지 부정이거나 auditAutoHideHours가 지났는가.
// 사람이 버튼을 누르면 reviewed_by가 그 사람으로 바뀌어 대상에서 빠진다. '타 브랜드 언급'은 사람만 정한다(12-21 결정).
export function isExpiredAuditCard(alert, { auditAutoHideHours = 0, now = Date.now() } = {}) {
  if (!(auditAutoHideHours > 0)) return false;
  if (!isAuditHold(alert) || isHumanReviewOnlyCategory(alert?.category)) return false;
  if (String(alert.reviewed_by).trim() === OWNER_PUBLIC_AUDIT_STRONG_ACTOR) return true;
  const alertedAt = Date.parse(alert?.alerted_at || '');
  return Number.isFinite(alertedAt) && now - alertedAt >= auditAutoHideHours * 60 * 60 * 1000;
}

function supabaseHeaders(config, extra = {}) {
  return {
    apikey: config.supabaseKey,
    Authorization: `Bearer ${config.supabaseKey}`,
    ...extra,
  };
}

async function supabaseJson(config, pathname, fetchImpl) {
  const response = await fetchImpl(`${config.supabaseUrl}/rest/v1/${pathname}`, {
    headers: supabaseHeaders(config),
  });
  if (!response.ok) throw new Error(`Supabase read failed (${response.status})`);
  return response.json();
}

export async function loadYouTubeOwnerTokens(config, fetchImpl = fetch) {
  const rows = await supabaseJson(config, 'meta_tokens?select=kind,token,expires_at&order=kind.asc', fetchImpl);
  return rows
    .filter((row) => String(row.kind || '').startsWith(OWNER_TOKEN_PREFIX) && row.token)
    .map((row) => ({
      channelId: String(row.kind).slice(OWNER_TOKEN_PREFIX.length),
      refreshToken: String(row.token),
      expiresAt: String(row.expires_at || ''),
    }))
    .filter((row) => row.channelId);
}

function alertSourceQuery(config) {
  if (config.alertScope === YOUTUBE_OWNER_ALERT_SCOPES.ORGANIC_SATELLITE) {
    return '&source=is.null&platform=eq.youtube';
  }
  return '&source=eq.youtube_ads';
}

function allowedVideoIdSet(config) {
  const values = config.allowedVideoIds instanceof Set
    ? [...config.allowedVideoIds]
    : Array.isArray(config.allowedVideoIds) ? config.allowedVideoIds : [];
  return new Set(values.map((value) => String(value || '').trim()).filter(Boolean));
}

export async function loadYouTubeOwnerAlerts(config, fetchImpl = fetch, { actionableOnly = false, now = Date.now() } = {}) {
  const rows = [];
  const auditCutoff = config.auditAutoHideHours > 0
    ? new Date(now - config.auditAutoHideHours * 60 * 60 * 1000).toISOString()
    : '';
  const expiredAuditFilter = auditCutoff
    ? `,and(review_decision.eq.hold,reviewed_by.eq.${OWNER_PUBLIC_AUDIT_ACTOR},alerted_at.lt.${auditCutoff})`
      + `,and(review_decision.eq.hold,reviewed_by.eq.${OWNER_PUBLIC_AUDIT_STRONG_ACTOR})`
    : '';
  for (let offset = 0; ; offset += 1000) {
    let pathname = 'negative_comment_alerts'
      + '?select=id,source,platform,comment_id,comment_text,post_url,category,review_decision,reviewed_by,reviewed_at,hidden_confirmed,hidden_confirmed_at,slack_channel_id,slack_ts,alerted_at'
      + alertSourceQuery(config)
      + '&order=alerted_at.asc'
      + `&offset=${offset}&limit=1000`;
    if (config.alertChannelId && config.alertMessageTs) {
      pathname += `&slack_channel_id=eq.${encodeURIComponent(config.alertChannelId)}`
        + `&slack_ts=eq.${encodeURIComponent(config.alertMessageTs)}`;
    }
    // 감사·재검증 호출은 전체 이력이 필요하므로 기본값은 false다. 상시 moderation만
    // 실제 처리 후보를 DB에서 좁혀, 이미 해결된 알림을 매 wake마다 다시 전송받지 않는다.
    if (actionableOnly && !config.singleAlert) {
      pathname += '&hidden_confirmed=not.is.true';
      pathname += config.autoHideAllNegatives
        ? `&or=(and(review_decision.is.null,reviewed_by.is.null,reviewed_at.is.null),review_decision.in.(complete,hide)${expiredAuditFilter})`
        : expiredAuditFilter
          ? `&or=(and(review_decision.is.null,reviewed_by.is.null,reviewed_at.is.null)${expiredAuditFilter})`
          : '&review_decision=is.null&reviewed_by=is.null&reviewed_at=is.null';
    }
    const page = await supabaseJson(config, pathname, fetchImpl);
    rows.push(...page);
    if (page.length < 1000) break;
  }
  const allowed = allowedVideoIdSet(config);
  if (config.alertScope !== YOUTUBE_OWNER_ALERT_SCOPES.ORGANIC_SATELLITE) return rows;
  // 오가닉 source=null에는 협찬·온드도 섞여 있다. 자동 실행은 run.js가 넘긴
  // 위성 YouTube 영상 ID 허용목록만 처리한다. 단일 [숨김]은 서명 검증된 웹 라우트가
  // 위성 카테고리를 확인한 뒤 dispatch하므로 해당 Slack 행 하나만 허용한다.
  if (config.singleAlert) return rows;
  // 재감사 카드는 소유·위성 채널 공개 댓글에서만 나오므로, 추적 목록 밖의 옛 영상이어도 기한이 지나면 숨긴다
  // (11-03: 미처리 89건 중 10건이 추적 밖 영상 — 카라멜 2편·위성 3편).
  const expired = (row) => isExpiredAuditCard(row, { auditAutoHideHours: config.auditAutoHideHours, now });
  if (!allowed.size) return rows.filter(expired);
  return rows.filter((row) => allowed.has(videoIdFromAlert(row)) || expired(row));
}

// 기존 광고 감사·동기화 호출부의 공개 API를 유지한다.
export async function loadYouTubeAdAlerts(config, fetchImpl = fetch) {
  return loadYouTubeOwnerAlerts({ ...config, alertScope: YOUTUBE_OWNER_ALERT_SCOPES.ADS }, fetchImpl);
}

function chunk(values, size) {
  const result = [];
  for (let index = 0; index < values.length; index += size) result.push(values.slice(index, index + size));
  return result;
}

export function videoIdFromAlert(alert) {
  const key = extractPostKey(alert.post_url);
  return key && key.startsWith('yt:') ? key.slice(3) : '';
}

async function googleJson(url, accessToken, fetchImpl) {
  const response = await fetchImpl(url, { headers: { Authorization: `Bearer ${accessToken}` } });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) {
    const reasons = (payload?.error?.errors || []).map((item) => item.reason).filter(Boolean);
    const resource = new URL(url).pathname.split('/').filter(Boolean).at(-1) || 'read';
    const error = new Error(`YouTube ${resource} failed (${response.status})${reasons.length ? `: ${reasons.join(',')}` : ''}`);
    error.status = response.status;
    error.reasons = reasons;
    throw error;
  }
  return payload;
}

export async function refreshAndVerifyOwner(config, owner, fetchImpl, maxRefreshes = 2) {
  return verifyOwnerAccessToken(config, owner, await refreshGoogleAccessToken(config, owner.refreshToken, fetchImpl), fetchImpl, maxRefreshes);
}

// 이미 받은 access token이 그 채널 소유자 것인지 확인한다(channels mine, 1 unit). 401이면 재발급 후 재시도.
export async function verifyOwnerAccessToken(config, owner, initialAccessToken, fetchImpl, maxRefreshes = 2) {
  let accessToken = initialAccessToken;
  const url = new URL(`${config.youtubeApiBase}/channels`);
  url.searchParams.set('part', 'id');
  url.searchParams.set('mine', 'true');
  url.searchParams.set('maxResults', '50');
  // 갓 발급한 토큰을 401로 거부하는 일시 현상(ownerAuthRetryFetch 주석) → 검증 호출도 재발급 후 재시도.
  let payload;
  for (let attempt = 0; ; attempt += 1) {
    try {
      payload = await googleJson(url, accessToken, fetchImpl);
      break;
    } catch (error) {
      if (error?.status !== 401 || attempt >= maxRefreshes) {
        error.stage = 'verify';
        throw error;
      }
      const delays = Array.isArray(config.youtubeOwnerAuthRetryDelaysMs) ? config.youtubeOwnerAuthRetryDelaysMs : [3000, 10000];
      const delayMs = Math.max(0, Number(delays[attempt] ?? delays.at(-1) ?? 0));
      if (delayMs > 0) await new Promise((resolve) => setTimeout(resolve, delayMs));
      accessToken = await refreshGoogleAccessToken(config, owner.refreshToken, fetchImpl);
    }
  }
  const ownedIds = (payload.items || []).map((item) => String(item.id || '')).filter(Boolean);
  if (!ownedIds.includes(owner.channelId)) {
    throw new Error(`Stored YouTube owner token no longer exposes expected channel ${owner.channelId}`);
  }
  return accessToken;
}

// 소유채널 수집 중 YouTube가 방금 발급·검증한 토큰을 401(authError)로 거부하는 일이 있다
// (2026-10-07~ 같은 커밋에서 회차마다 다른 채널·다른 엔드포인트가 1~2건씩 실패).
// 채널 루프는 중간 결과(stateUpdates·entries)를 쌓으므로 채널 전체를 재시도하면 중복된다 →
// 요청 단위로: YouTube API 401이면 Google tokeninfo로 토큰 상태를 먼저 확인한다.
// tokeninfo가 유효한데 YouTube만 거부한 경우에는 backoff 뒤 같은 토큰으로 한 번 더 시도한다.
// 실제 무효이거나 같은 토큰 재시도도 401이면 새 토큰을 받아 그 요청만 다시 시도한다.
// 이후 요청도 새 토큰을 쓴다(호출부는 옛 토큰 문자열을 계속 넘기므로 헤더를 교체).
// 재발급 자체가 실패하면(토큰 폐기 등) 그 오류를 그대로 올려 채널 실패로 기록된다.
// 상한 5: 10-08 진단상 새 토큰도 수 초~수 분 내 무효화(tokeninfo invalid_token)되지만 재발급은 대부분 통과.
// 영상 수백 개를 훑는 수집 루프는 한 채널에서 여러 번 걸릴 수 있어 2회로는 부족했다.
export function ownerAuthRetryFetch(config, owner, initialToken, fetchImpl = fetch, maxRefreshes = 5) {
  const state = { token: initialToken, refreshes: 0, events: [] };
  const apiBase = String(config.youtubeApiBase || '');
  // 즉시 재시도가 같은 거부 구간에 걸리는 것을 피한다. 유효 토큰은 대기 후 그대로 재시도하고,
  // invalid_token이면 새 토큰을 먼저 받은 뒤 전파 대기 후 재시도한다.
  const delays = Array.isArray(config.youtubeOwnerAuthRetryDelaysMs) ? config.youtubeOwnerAuthRetryDelaysMs : [3000, 10000, 15000];
  const send = (url, init, token) => fetchImpl(url, {
    ...init,
    headers: { ...(init?.headers || {}), Authorization: `Bearer ${token}` },
  });
  const wrapped = async (url, init = {}) => {
    if (!apiBase || !String(url).startsWith(apiBase)) return fetchImpl(url, init);
    let response = await send(url, init, state.token);
    while (response.status === 401 && state.refreshes < maxRefreshes) {
      // 진단: 거부된 토큰이 Google 기준으로도 무효인지(폐기) vs 유효한데 YouTube만 거부하는지.
      const event = {
        endpoint: new URL(String(url)).pathname.split('/').filter(Boolean).at(-1) || '',
        tokeninfo: await probeTokenInfo(state.token, fetchImpl),
      };
      const delayMs = Math.max(0, Number(delays[state.refreshes] ?? delays.at(-1) ?? 0));
      const tokenLooksValid = event.tokeninfo.status === 200 && event.tokeninfo.youtubeScope === true;
      if (tokenLooksValid) {
        if (delayMs > 0) await new Promise((resolve) => setTimeout(resolve, delayMs));
        response = await send(url, init, state.token);
        event.sameTokenRetryStatus = response.status;
        if (response.status !== 401) {
          event.refreshed = false;
          event.sameToken = true;
          event.delayMs = delayMs;
          event.retryStatus = response.status;
          state.events.push(event);
          break;
        }
      }
      state.refreshes += 1;
      const previous = state.token;
      state.token = await refreshGoogleAccessToken(config, owner.refreshToken, fetchImpl);
      event.sameToken = state.token === previous;
      event.refreshed = true;
      event.delayMs = delayMs;
      if (!tokenLooksValid && delayMs > 0) await new Promise((resolve) => setTimeout(resolve, delayMs));
      response = await send(url, init, state.token);
      event.retryStatus = response.status;
      state.events.push(event);
    }
    return response;
  };
  return { fetch: wrapped, state };
}

// tokeninfo: 토큰 값은 기록하지 않고 유효 여부·남은 시간·youtube 스코프 유무만 남긴다.
async function probeTokenInfo(token, fetchImpl) {
  try {
    const response = await fetchImpl('https://oauth2.googleapis.com/tokeninfo', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ access_token: token }),
    });
    const payload = await response.json().catch(() => ({}));
    return {
      status: response.status,
      expiresIn: Number(payload.expires_in) || null,
      youtubeScope: /youtube/.test(String(payload.scope || '')),
      error: String(payload.error || payload.error_description || ''),
    };
  } catch (error) {
    return { status: 0, error: String(error?.message || error) };
  }
}

export async function mapVideosToOwners(config, alerts, owners, accessTokens, fetchImpl = fetch) {
  const unresolved = new Set(alerts.map(videoIdFromAlert).filter(Boolean));
  const ownerByVideo = new Map();
  const ownerErrors = [];
  const ownedChannelIds = new Set(owners.map((owner) => owner.channelId));
  for (const owner of owners) {
    if (!unresolved.size) break;
    const accessToken = accessTokens.get(owner.channelId);
    if (!accessToken) continue;
    for (const ids of chunk([...unresolved], 50)) {
      const url = new URL(`${config.youtubeApiBase}/videos`);
      url.searchParams.set('part', 'id,snippet');
      url.searchParams.set('id', ids.join(','));
      url.searchParams.set('maxResults', '50');
      let payload;
      try {
        payload = await googleJson(url, accessToken, fetchImpl);
      } catch (error) {
        ownerErrors.push({ channelId: owner.channelId, stage: 'videos', error: error.message });
        break;
      }
      for (const item of payload.items || []) {
        const videoId = String(item.id || '');
        const channelId = String(item.snippet?.channelId || '');
        if (!videoId) continue;
        // 공개/일부공개 영상은 첫 번째 유효 토큰의 videos.list 한 번으로도 실제
        // channelId를 알 수 있다. 비공개라 응답에서 빠진 ID만 다음 소유자 토큰으로 재조회한다.
        unresolved.delete(videoId);
        if (!ownedChannelIds.has(channelId)) continue;
        const existing = ownerByVideo.get(videoId);
        if (existing && existing !== channelId) throw new Error(`Ambiguous YouTube video owner for ${videoId}`);
        ownerByVideo.set(videoId, channelId);
      }
    }
  }
  return { ownerByVideo, ownerErrors };
}

const KEEP_REVIEW_DECISIONS = new Set([
  'false_positive', 'ignore', 'complete', 'approve', 'hold', 'unhide',
]);

function alertDisposition(alert, { singleAlert = false, autoHideAllNegatives = false, auditAutoHideHours = 0, now = Date.now() } = {}) {
  const decision = String(alert.review_decision || '').trim().toLowerCase();
  // author_banned = 작성자 밴으로 이미 플랫폼에서 숨겨진 종결 상태 → 재처리 대상 아님.
  if (alert.hidden_confirmed === true || decision === 'hidden' || decision === 'author_banned') return 'hidden';
  // 사람이 기한 내 처리하지 않은 재감사 카드(hold, 행위자=재감사)는 자동 숨김 대상.
  if (isExpiredAuditCard(alert, { auditAutoHideHours, now })) return 'eligible';
  // 인지 광고 상시 자동 숨김은 [완료]로 카드가 정리된 댓글도 실제 플랫폼에서 숨긴다.
  // persistHiddenRows는 사람의 결정/행위자를 덮지 않으므로 감사 이력은 그대로 남는다.
  if (autoHideAllNegatives && ['complete', 'hide'].includes(decision)) return 'eligible';
  if (KEEP_REVIEW_DECISIONS.has(decision)) return 'human_keep';
  // [숨김] 클릭은 라우트가 먼저 decision=hide와 실제 Slack 행위자를 기록한 뒤
  // 단일 워크플로를 호출한다. 이 경우만 숨김 실행 대상으로 남긴다.
  if (decision === 'hide') return singleAlert ? 'eligible' : 'human_keep';
  // 알 수 없는 사람 결정이나 결정값 없이 행위자/시각만 있는 행도 fail-closed.
  if (decision || alert.reviewed_by || alert.reviewed_at) return 'human_keep';
  // '타 브랜드 언급'은 사람이 보고 정하는 카드다(12-21 사용자 결정). 사람이 [숨김]을 누르면 위 decision=hide 경로로 숨긴다.
  if (isHumanReviewOnlyCategory(alert.category)) return 'human_review';
  return 'eligible';
}

export function groupAlertsByOwner(alerts, ownerByVideo, options = {}) {
  const groups = new Map();
  let missingCommentId = 0;
  let unmatchedVideo = 0;
  let alreadyMarkedHidden = 0;
  let skippedHumanDecision = 0;
  let awaitingHumanReview = 0;
  for (const alert of alerts) {
    const disposition = alertDisposition(alert, options);
    if (disposition === 'hidden') {
      alreadyMarkedHidden += 1;
      continue;
    }
    if (disposition === 'human_keep') {
      skippedHumanDecision += 1;
      continue;
    }
    if (disposition === 'human_review') {
      awaitingHumanReview += 1;
      continue;
    }
    if (!String(alert.comment_id || '').trim()) {
      missingCommentId += 1;
      continue;
    }
    const owner = ownerByVideo.get(videoIdFromAlert(alert));
    if (!owner) {
      unmatchedVideo += 1;
      continue;
    }
    if (!groups.has(owner)) groups.set(owner, []);
    groups.get(owner).push(alert);
  }
  return { groups, missingCommentId, unmatchedVideo, alreadyMarkedHidden, skippedHumanDecision, awaitingHumanReview };
}

async function listVisibleCommentIds(config, ids, accessToken, fetchImpl) {
  const visible = new Set();
  for (const batch of chunk(ids, 50)) {
    const url = new URL(`${config.youtubeApiBase}/comments`);
    url.searchParams.set('part', 'id,snippet');
    url.searchParams.set('id', batch.join(','));
    const payload = await googleJson(url, accessToken, fetchImpl);
    for (const item of payload.items || []) {
      const status = String(item.snippet?.moderationStatus || '').trim().toLowerCase();
      // comments.list 테스트 스텁/일부 응답은 moderationStatus를 생략한다. 이 경우와
      // published만 공개로 취급하고, heldForReview/likelySpam/rejected는 비공개다.
      if (item.id && (!status || status === 'published')) visible.add(String(item.id));
    }
  }
  return visible;
}

// 전수 감사에서는 comments.list의 moderationStatus까지 읽어 실제 rejected와
// API 목록에서 사라진 댓글(숨김 또는 삭제)을 구분한다. 댓글 ID는 반환 객체 내부에서만
// 사용하고 CLI 결과/Actions 요약에는 절대 포함하지 않는다.
export async function listYouTubeCommentStatesIsolated(config, ids, accessToken, fetchImpl = fetch) {
  const result = {
    visible: new Set(),
    rejected: new Set(),
    heldForReview: new Set(),
    likelySpam: new Set(),
    missing: new Set(),
    failed: [],
    channelError: null,
  };
  async function visit(batch) {
    if (!batch.length || result.channelError) return;
    try {
      const url = new URL(`${config.youtubeApiBase}/comments`);
      url.searchParams.set('part', 'id,snippet');
      url.searchParams.set('id', batch.join(','));
      const payload = await googleJson(url, accessToken, fetchImpl);
      const returned = new Set();
      for (const item of payload.items || []) {
        const id = String(item.id || '');
        if (!id) continue;
        returned.add(id);
        const status = String(item.snippet?.moderationStatus || '').trim().toLowerCase();
        if (status === 'rejected') result.rejected.add(id);
        else if (status === 'heldforreview') result.heldForReview.add(id);
        else if (status === 'likelyspam') result.likelySpam.add(id);
        else result.visible.add(id);
      }
      for (const id of batch) if (!returned.has(id)) result.missing.add(id);
    } catch (error) {
      if (Number(error?.status) === 403) {
        result.channelError = errorInfo(error);
        return;
      }
      if (batch.length > 1) {
        const midpoint = Math.ceil(batch.length / 2);
        await visit(batch.slice(0, midpoint));
        await visit(batch.slice(midpoint));
        return;
      }
      if (isUnavailableError(error)) result.missing.add(batch[0]);
      else result.failed.push({ id: batch[0], error: errorInfo(error) });
    }
  }
  for (const batch of chunk(ids, 50)) await visit(batch);
  return result;
}

function errorInfo(error) {
  return {
    status: Number(error?.status) || 0,
    reasons: Array.isArray(error?.reasons) ? error.reasons : [],
    message: String(error?.message || 'unknown error').slice(0, 240),
  };
}

function isUnavailableError(error) {
  const info = errorInfo(error);
  return info.status === 404 || info.reasons.includes('commentNotFound');
}

async function listVisibleCommentIdsIsolated(config, ids, accessToken, fetchImpl) {
  const result = { visible: new Set(), unavailable: new Set(), failed: [], channelError: null };
  async function visit(batch) {
    if (!batch.length || result.channelError) return;
    try {
      const visible = await listVisibleCommentIds(config, batch, accessToken, fetchImpl);
      for (const id of visible) result.visible.add(id);
      for (const id of batch) if (!visible.has(id)) result.unavailable.add(id);
    } catch (error) {
      if (Number(error?.status) === 403) {
        result.channelError = errorInfo(error);
        return;
      }
      if (batch.length > 1) {
        const midpoint = Math.ceil(batch.length / 2);
        await visit(batch.slice(0, midpoint));
        await visit(batch.slice(midpoint));
        return;
      }
      if (isUnavailableError(error)) result.unavailable.add(batch[0]);
      else result.failed.push({ id: batch[0], error: errorInfo(error) });
    }
  }
  for (const batch of chunk(ids, 50)) await visit(batch);
  return result;
}

async function hideComments(config, ids, accessToken, fetchImpl) {
  const url = new URL(`${config.youtubeApiBase}/comments/setModerationStatus`);
  url.searchParams.set('id', ids.join(','));
  url.searchParams.set(
    'moderationStatus',
    config.moderationStatus || YOUTUBE_OWNER_DEFAULT_MODERATION_STATUS,
  );
  const response = await fetchImpl(url, {
    method: 'POST',
    headers: { Authorization: `Bearer ${accessToken}` },
  });
  if (response.ok) return;
  const payload = await response.json().catch(() => ({}));
  const reasons = (payload?.error?.errors || []).map((item) => item.reason).filter(Boolean);
  const error = new Error(`YouTube moderation failed (${response.status})${reasons.length ? `: ${reasons.join(',')}` : ''}`);
  error.status = response.status;
  error.reasons = reasons;
  throw error;
}

export async function rejectCommentsIsolated(config, ids, accessToken, fetchImpl, onConfirmed) {
  const result = {
    confirmed: [],
    unavailable: [],
    failed: [],
    acceptedUnverified: [],
    verificationRetries: 0,
    channelError: null,
  };
  async function visit(batch) {
    if (!batch.length || result.channelError) return;
    try {
      await hideComments(config, batch, accessToken, fetchImpl);
    } catch (error) {
      if (Number(error?.status) === 403) {
        result.channelError = errorInfo(error);
        return;
      }
      if (batch.length > 1) {
        const midpoint = Math.ceil(batch.length / 2);
        await visit(batch.slice(0, midpoint));
        await visit(batch.slice(midpoint));
        return;
      }
      if (isUnavailableError(error)) result.unavailable.push(batch[0]);
      else result.failed.push({ id: batch[0], error: errorInfo(error) });
      return;
    }

    // setModerationStatus는 성공 시 본문 없이 204만 반환한다. rejected 댓글은 목록에서
    // 사라지지만 그 반영이 수 초 늦을 수 있으므로, POST를 반복하지 않고 아직 보이는
    // 댓글만 짧게 재조회한다. 확정 전에는 DB/Slack을 성공으로 바꾸지 않는다.
    const maxAttempts = positiveInt(config.hideVerificationAttempts, 5, 10);
    const delayMs = positiveInt(config.hideVerificationDelayMs, 3_000, 30_000);
    const sleep = typeof config.sleep === 'function' ? config.sleep : wait;
    const confirmedSet = new Set();
    let pending = [...batch];
    for (let attempt = 1; attempt <= maxAttempts && pending.length; attempt += 1) {
      const verification = await listVisibleCommentIdsIsolated(config, pending, accessToken, fetchImpl);
      if (verification.channelError) {
        result.acceptedUnverified.push(...pending);
        result.channelError = verification.channelError;
        break;
      }
      for (const id of verification.unavailable) confirmedSet.add(id);
      const failed = new Set(verification.failed.map((item) => item.id));
      pending = pending.filter((id) => verification.visible.has(id) || failed.has(id));
      if (pending.length && attempt < maxAttempts) {
        result.verificationRetries += 1;
        await sleep(delayMs);
      }
    }
    const confirmed = batch.filter((id) => confirmedSet.has(id));
    if (confirmed.length) {
      result.confirmed.push(...confirmed);
      await onConfirmed(confirmed);
    }
    // 모든 재확인 뒤에도 보이거나 조회가 실패한 댓글은 성공으로 기록하지 않는다.
    // 다음 15분 회차의 사전 조회가 실제 비노출을 확인하면 멱등하게 수렴한다.
    if (!result.channelError) result.acceptedUnverified.push(...pending);
  }
  for (const batch of chunk(ids, config.batchSize)) await visit(batch);
  return result;
}

function encodedList(values) {
  return values.map((value) => `"${String(value).replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`).join(',');
}

export const HIDE_UNVERIFIED_MAX_ATTEMPTS = 3;
export const HIDE_UNVERIFIED_DECISION = 'manual_required';
export const HIDE_UNVERIFIED_ACTOR = 'youtube-owner-hide-unverified';

// 숨김 요청이 접수(204)됐지만 확인이 안 된 댓글의 시도 횟수를 원장(hide-unverified:<id>:<n>)에 남긴다.
// 상한(3회)에 닿은 댓글 ID를 돌려준다 — 그 댓글은 사람(스튜디오 삭제)에게 넘기고 다시 시도하지 않는다.
// 승인 봇이 처리한 적 있는(held-review:<id>) 댓글이 지금 공개라면 봇이 공개한 것이고, 그런 댓글은 API로 다시
// 숨겨지지 않는다(11-04~05 3/3 재현). 첫 미확인에서 바로 사람 몫으로 넘긴다 — 3회를 채우다 quota 소진에 걸리면
// 삭제 요청 카드가 반나절 늦게 나간다(11-05 -9Yha1bKHsY: 08:26 첫 시도 → 17:08 카드).
export async function recordUnverifiedHideAttempts(config, commentIds, fetchImpl, now = Date.now()) {
  const ids = [...new Set(commentIds.map(String).filter(Boolean))];
  if (!ids.length) return [];
  const keysFor = (id) => Array.from({ length: HIDE_UNVERIFIED_MAX_ATTEMPTS }, (_, i) => `hide-unverified:${id}:${i + 1}`);
  const existing = new Set();
  for (const batch of chunk(ids, 30)) {
    const list = batch.flatMap((id) => [...keysFor(id), `held-review:${id}`]).map((key) => `"${key.replace(/"/g, '')}"`).join(',');
    const response = await fetchImpl(
      `${config.supabaseUrl}/rest/v1/cost_usage_ledger?select=run_key&run_key=${encodeURIComponent(`in.(${list})`)}`,
      { headers: supabaseHeaders(config) },
    );
    if (!response.ok) throw new Error(`hide-unverified ledger read failed (${response.status})`);
    for (const row of await response.json()) existing.add(String(row.run_key));
  }
  const kstDate = kstDateKey(now);
  const inserts = [];
  const capped = [];
  for (const id of ids) {
    const done = keysFor(id).filter((key) => existing.has(key)).length;
    const next = Math.min(done + 1, HIDE_UNVERIFIED_MAX_ATTEMPTS);
    if (done < HIDE_UNVERIFIED_MAX_ATTEMPTS) inserts.push({ run_key: `hide-unverified:${id}:${next}`, kst_date: kstDate, apify_usd: 0, anthropic_usd: 0 });
    if (next >= HIDE_UNVERIFIED_MAX_ATTEMPTS || existing.has(`held-review:${id}`)) capped.push(id);
  }
  if (inserts.length) {
    const response = await fetchImpl(`${config.supabaseUrl}/rest/v1/cost_usage_ledger?on_conflict=run_key`, {
      method: 'POST',
      headers: supabaseHeaders(config, { 'Content-Type': 'application/json', Prefer: 'resolution=ignore-duplicates,return=minimal' }),
      body: JSON.stringify(inserts),
    });
    if (!response.ok) throw new Error(`hide-unverified ledger write failed (${response.status})`);
  }
  return capped;
}

async function patchRows(config, ids, body, fetchImpl) {
  if (!ids.length) return 0;
  let updated = 0;
  for (const batch of chunk(ids, 100)) {
    const response = await fetchImpl(
      `${config.supabaseUrl}/rest/v1/negative_comment_alerts?id=in.(${encodeURIComponent(encodedList(batch))})${alertSourceQuery(config)}`,
      {
        method: 'PATCH',
        headers: supabaseHeaders(config, {
          'Content-Type': 'application/json',
          Prefer: 'return=representation',
        }),
        body: JSON.stringify(body),
      },
    );
    if (!response.ok) throw new Error(`Supabase moderation audit update failed (${response.status})`);
    const rows = await response.json().catch(() => []);
    updated += Array.isArray(rows) ? rows.length : 0;
  }
  return updated;
}

export async function persistHiddenRows(config, alerts, fetchImpl = fetch, now = Date.now()) {
  // 사람의 결정·행위자는 감사 원본이다. [숨김] 클릭 행도 decision=hide와 실제
  // Slack user를 그대로 두고, 카드의 '숨김 처리 완료' 상태로 플랫폼 결과를 표현한다.
  // 자동 일괄 숨김으로 아직 사람이 검토하지 않은 행만 서비스 계정 결정으로 기록한다.
  // 재감사 카드(hold, 행위자=재감사)는 사람 결정이 아니므로 자동 숨김 결과로 기록한다(감사 원본=사람 결정만 보존).
  const isAuditCard = isAuditHold;
  const unreviewed = alerts
    .filter((alert) => (!alert.review_decision && !alert.reviewed_by && !alert.reviewed_at) || isAuditCard(alert))
    .map((alert) => alert.id);
  const reviewed = alerts
    .filter((alert) => (alert.review_decision || alert.reviewed_by || alert.reviewed_at) && !isAuditCard(alert))
    .map((alert) => alert.id);
  const confirmedAt = new Date(now).toISOString();
  let confirmed = 0;
  if (unreviewed.length) {
    confirmed += await patchRows(config, unreviewed, {
      review_decision: 'hidden',
      reviewed_by: config.actor,
      reviewed_at: confirmedAt,
      hidden_confirmed: true,
      hidden_confirmed_at: confirmedAt,
    }, fetchImpl);
  }
  if (reviewed.length) {
    confirmed += await patchRows(config, reviewed, {
      hidden_confirmed: true,
      hidden_confirmed_at: confirmedAt,
    }, fetchImpl);
  }
  return confirmed;
}

export async function moderateYouTubeOwnerAlerts(config = loadYouTubeOwnerModerationConfig(), fetchImpl = fetch, now = Date.now()) {
  const alerts = await loadYouTubeOwnerAlerts(config, fetchImpl, { actionableOnly: !config.singleAlert, now });
  const dispositionOptions = {
    singleAlert: config.singleAlert,
    autoHideAllNegatives: config.autoHideAllNegatives,
    auditAutoHideHours: config.auditAutoHideHours || 0,
    now,
  };
  const candidateAlerts = alerts.filter((alert) => alertDisposition(alert, dispositionOptions) === 'eligible');
  const allowed = allowedVideoIdSet(config);
  const trackedEligibleCandidates = allowed.size
    ? candidateAlerts.filter((alert) => allowed.has(videoIdFromAlert(alert))).length
    : 0;
  // 숨길 후보가 없으면 OAuth refresh·YouTube API를 전혀 호출하지 않는다. 15분 웨이크에서
  // 미처리 댓글이 없을 때 채널 수만큼 토큰을 갱신하는 낭비를 막는다.
  if (!candidateAlerts.length) {
    return {
      dryRun: config.dryRun,
      alertScope: config.alertScope || YOUTUBE_OWNER_ALERT_SCOPES.ADS,
      totalAlerts: alerts.length,
      eligibleCandidates: 0,
      trackedEligibleCandidates,
      matchedCandidates: 0,
      ownerTokens: 0,
      validOwnerTokens: 0,
      ownerTokenFailures: [],
      ownerMappingFailures: [],
      matchedVideos: 0,
      missingCommentId: 0,
      unmatchedVideo: 0,
      alreadyMarkedHidden: alerts.filter((row) => alertDisposition(row, dispositionOptions) === 'hidden').length,
      skippedHumanDecision: alerts.filter((row) => alertDisposition(row, dispositionOptions) === 'human_keep').length,
      awaitingHumanReview: alerts.filter((row) => alertDisposition(row, dispositionOptions) === 'human_review').length,
      attempted: 0,
      hidden: 0,
      unavailableOrAlreadyHidden: 0,
      moderationUnavailable: 0,
      moderationFailed: 0,
      acceptedUnverified: 0,
      verificationRetries: 0,
      channelFailures: 0,
      persistenceFailed: 0,
      dbUpdated: 0,
      slackUpdated: 0,
      slackUpdateFailed: 0,
      owners: [],
    };
  }
  const owners = await loadYouTubeOwnerTokens(config, fetchImpl);
  if (!owners.length) throw new Error('No stored YouTube owner OAuth tokens');
  const accessTokens = new Map();
  const refreshedOwners = [];
  const ownerTokenFailures = [];
  // 토큰 재발급(OAuth)은 YouTube quota가 들지 않는다. 소유 확인(channels mine, 1 unit)은 실제로 숨길 댓글이
  // 있는 채널만 한다 — 예전엔 15분마다 11개 채널 전부 확인해 숨김 1건에도 ~25 unit씩 썼다(11-06, 72% 경고).
  for (const owner of owners) {
    try {
      accessTokens.set(owner.channelId, await refreshGoogleAccessToken(config, owner.refreshToken, fetchImpl));
      refreshedOwners.push(owner);
    } catch (error) {
      ownerTokenFailures.push({ channelId: owner.channelId, stage: 'token', error: errorInfo(error) });
    }
  }
  if (!refreshedOwners.length) {
    throw new Error(`All stored YouTube owner OAuth tokens failed (${ownerTokenFailures.length}/${owners.length})`);
  }

  const mapped = await mapVideosToOwners(config, candidateAlerts, refreshedOwners, accessTokens, fetchImpl);
  const grouped = groupAlertsByOwner(alerts, mapped.ownerByVideo, dispositionOptions);
  const validOwners = [];
  for (const owner of refreshedOwners) {
    if (!(grouped.groups.get(owner.channelId) || []).length) continue;
    try {
      accessTokens.set(owner.channelId, await verifyOwnerAccessToken(config, owner, accessTokens.get(owner.channelId), fetchImpl));
      validOwners.push(owner);
    } catch (error) {
      // 소유 확인 실패 채널의 댓글은 이번 회차에 건드리지 않는다(다음 회차 재시도).
      grouped.groups.delete(owner.channelId);
      ownerTokenFailures.push({ channelId: owner.channelId, stage: 'token', error: errorInfo(error) });
    }
  }
  const matchedCandidates = [...grouped.groups.values()]
    .reduce((sum, rows) => sum + rows.length, 0);
  const result = {
    dryRun: config.dryRun,
    alertScope: config.alertScope || YOUTUBE_OWNER_ALERT_SCOPES.ADS,
    totalAlerts: alerts.length,
    eligibleCandidates: candidateAlerts.length,
    trackedEligibleCandidates,
    matchedCandidates,
    ownerTokens: owners.length,
    validOwnerTokens: validOwners.length,
    ownerTokenFailures,
    ownerMappingFailures: mapped.ownerErrors,
    matchedVideos: mapped.ownerByVideo.size,
    missingCommentId: grouped.missingCommentId,
    unmatchedVideo: grouped.unmatchedVideo,
    alreadyMarkedHidden: grouped.alreadyMarkedHidden,
    skippedHumanDecision: grouped.skippedHumanDecision,
    awaitingHumanReview: grouped.awaitingHumanReview,
    attempted: 0,
    hidden: 0,
    unavailableOrAlreadyHidden: 0,
    moderationUnavailable: 0,
    moderationFailed: 0,
    acceptedUnverified: 0,
    verificationRetries: 0,
    channelFailures: 0,
    persistenceFailed: 0,
    dbUpdated: 0,
    slackUpdated: 0,
    slackUpdateFailed: 0,
    owners: [],
  };

  for (const owner of validOwners) {
    const ownerAlerts = grouped.groups.get(owner.channelId) || [];
    const rowsByComment = new Map();
    for (const alert of ownerAlerts) {
      const id = String(alert.comment_id);
      if (!rowsByComment.has(id)) rowsByComment.set(id, []);
      rowsByComment.get(id).push(alert);
    }
    const commentIds = [...rowsByComment.keys()];
    const ownerResult = {
      channelId: owner.channelId,
      alertRows: ownerAlerts.length,
      uniqueComments: commentIds.length,
      visible: 0,
      hidden: 0,
      unavailableOrAlreadyHidden: 0,
      moderationUnavailable: 0,
      moderationFailed: 0,
      acceptedUnverified: 0,
      verificationRetries: 0,
      error: null,
    };
    if (!commentIds.length) {
      result.owners.push(ownerResult);
      continue;
    }

    const visibility = await listVisibleCommentIdsIsolated(
      config,
      commentIds,
      accessTokens.get(owner.channelId),
      fetchImpl,
    );
    if (visibility.channelError) {
      ownerResult.error = { stage: 'list', ...visibility.channelError };
      result.channelFailures += 1;
      result.owners.push(ownerResult);
      continue;
    }
    const visibilityFailed = new Set(visibility.failed.map((item) => item.id));
    const visibleIds = commentIds.filter((id) => visibility.visible.has(id));
    const unavailableIds = commentIds.filter((id) => visibility.unavailable.has(id));
    const unavailable = unavailableIds.length;
    ownerResult.visible = visibleIds.length;
    ownerResult.unavailableOrAlreadyHidden = unavailable;
    ownerResult.moderationFailed += visibilityFailed.size;
    result.attempted += visibleIds.length;
    result.unavailableOrAlreadyHidden += unavailable;
    result.moderationFailed += visibilityFailed.size;

    // 직전 실행에서 204를 받았지만 전파 지연으로 즉시 확인되지 않았던 댓글은 다음 실행에서
    // 여기로 들어온다. 현재 소유자 조회에서 더 이상 공개되지 않는 미처리 알림은 해결 상태로
    // DB·Slack을 수렴시켜 버튼이 영구히 남는 문제를 막는다. 사람 결정 행은 애초 그룹에서 제외된다.
    if (!config.dryRun && unavailableIds.length) {
      const resolvedRows = unavailableIds.flatMap((id) => rowsByComment.get(id) || []);
      try {
        result.dbUpdated += await persistHiddenRows(config, resolvedRows, fetchImpl, now);
      } catch (error) {
        result.persistenceFailed += resolvedRows.length;
        ownerResult.error ||= { stage: 'database-reconcile', ...errorInfo(error) };
      }
      if (resolvedRows.length && config.slackBotToken) {
        try {
          const slack = await syncHiddenYouTubeSlackCards(config, resolvedRows, fetchImpl);
          result.slackUpdated += slack.updated;
          result.slackUpdateFailed += slack.failed;
        } catch (error) {
          result.slackUpdateFailed += resolvedRows.length;
          ownerResult.error ||= { stage: 'slack-reconcile', ...errorInfo(error) };
        }
      }
    }

    if (!config.dryRun && visibleIds.length) {
      const onConfirmed = async (confirmedIds) => {
        const hiddenRows = confirmedIds.flatMap((id) => rowsByComment.get(id) || []);
        try {
          result.dbUpdated += await persistHiddenRows(config, hiddenRows, fetchImpl, now);
        } catch (error) {
          result.persistenceFailed += hiddenRows.length;
          ownerResult.error ||= { stage: 'database', ...errorInfo(error) };
        }
        if (hiddenRows.length && config.slackBotToken) {
          try {
            const slack = await syncHiddenYouTubeSlackCards(config, hiddenRows, fetchImpl);
            result.slackUpdated += slack.updated;
            result.slackUpdateFailed += slack.failed;
          } catch (error) {
            result.slackUpdateFailed += hiddenRows.length;
            ownerResult.error ||= { stage: 'slack', ...errorInfo(error) };
          }
        }
      };
      const moderation = await rejectCommentsIsolated(
        config,
        visibleIds,
        accessTokens.get(owner.channelId),
        fetchImpl,
        onConfirmed,
      );
      ownerResult.hidden = moderation.confirmed.length;
      ownerResult.moderationUnavailable = moderation.unavailable.length;
      ownerResult.moderationFailed += moderation.failed.length;
      ownerResult.acceptedUnverified = moderation.acceptedUnverified.length;
      ownerResult.verificationRetries = moderation.verificationRetries;
      result.hidden += moderation.confirmed.length;
      result.moderationUnavailable += moderation.unavailable.length;
      result.moderationFailed += moderation.failed.length;
      result.acceptedUnverified += moderation.acceptedUnverified.length;
      result.verificationRetries += moderation.verificationRetries;
      // 204를 받고도 계속 공개인 댓글은 매 회차 재시도하면 회당 ~55 unit을 영구히 태운다
      // (11-04: 댓글 1개 재시도가 하루 quota를 거덜내 소유채널 전 기능이 10시간 멈춤). 상한을 넘으면 사람 몫으로 넘긴다.
      if (!config.dryRun && !config.singleAlert && moderation.acceptedUnverified.length) {
        try {
          const capped = await recordUnverifiedHideAttempts(config, moderation.acceptedUnverified, fetchImpl, now);
          const cappedRows = capped.flatMap((id) => rowsByComment.get(id) || []);
          if (cappedRows.length) {
            await patchRows(config, cappedRows.map((row) => row.id), {
              review_decision: HIDE_UNVERIFIED_DECISION,
              reviewed_by: HIDE_UNVERIFIED_ACTOR,
              reviewed_at: new Date(now).toISOString(),
            }, fetchImpl);
            result.manualRequired = (result.manualRequired || 0) + capped.length;
            result.manualRequiredRows = [...(result.manualRequiredRows || []), ...cappedRows];
          }
        } catch (error) {
          ownerResult.error ||= { stage: 'unverified-cap', ...errorInfo(error) };
        }
      }
      if (moderation.channelError) {
        ownerResult.error = { stage: 'moderation', ...moderation.channelError };
        result.channelFailures += 1;
      }
    }
    result.owners.push(ownerResult);
  }
  return result;
}

async function writeSummary(result) {
  const file = String(process.env.GITHUB_STEP_SUMMARY || '').trim();
  if (!file) return;
  const lines = [
    '## YouTube 소유 채널 댓글 일괄 숨김',
    '',
    `- 모드: ${result.dryRun ? 'DRY RUN' : '실제 숨김'}`,
    `- 전체 YouTube 광고 알림: ${result.totalAlerts}`,
    `- 사람 결정으로 제외(무시·완료 등): ${result.skippedHumanDecision}`,
    `- 사람 판단 대기(타 브랜드 언급, 자동 숨김 안 함): ${result.awaitingHumanReview ?? 0}`,
    `- 실제 숨김: ${result.hidden}`,
    `- 이미 숨김/삭제되어 조회 불가: ${result.unavailableOrAlreadyHidden}`,
    `- 숨김 중 삭제·미존재: ${result.moderationUnavailable}`,
    `- 숨김 실패: ${result.moderationFailed}`,
    `- API 접수 후 확인 불가: ${result.acceptedUnverified}`,
    `- 전파 지연 재확인: ${result.verificationRetries}`,
    `- 채널 단위 실패: ${result.channelFailures} (토큰 실패 ${result.ownerTokenFailures.length})`,
    `- 소유 채널 미매칭: ${result.unmatchedVideo}`,
    `- DB 갱신: ${result.dbUpdated}`,
    `- Slack 카드 갱신: ${result.slackUpdated} (실패 ${result.slackUpdateFailed})`,
    '',
    '| 소유 채널 ID | 알림 행 | 고유 댓글 | 현재 노출 | 숨김 | 조회 불가 | 실패 |',
    '|---|---:|---:|---:|---:|---:|---:|',
    ...result.owners.map((owner) => `| ${owner.channelId} | ${owner.alertRows} | ${owner.uniqueComments} | ${owner.visible} | ${owner.hidden} | ${owner.unavailableOrAlreadyHidden + owner.moderationUnavailable} | ${owner.moderationFailed + (owner.error ? 1 : 0)} |`),
    '',
    '> 댓글 본문·작성자·댓글 ID·OAuth 토큰은 로그에 기록하지 않습니다.',
    '',
  ];
  await appendFile(file, lines.join('\n'), 'utf8');
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  moderateYouTubeOwnerAlerts()
    .then(async (result) => {
      console.log(JSON.stringify(result, null, 2));
      await writeSummary(result);
    })
    .catch((error) => {
      console.error(error.message);
      process.exitCode = 1;
    });
}
