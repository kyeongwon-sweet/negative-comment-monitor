import { loadMetaAdsConfig } from './meta-ads.js';
import { fetchYouTubeVideoCommentsWithMeta } from './youtube-ads.js';
import { loadYouTubeOwnerTokens, ownerAuthRetryFetch, refreshAndVerifyOwner } from './youtube-owner-moderation.js';
import { YOUTUBE_SATELLITE_CHANNELS } from './youtube-satellite-oauth.js';
import { extractPostKey } from './delta.js';
import { isKbongText, KBONG_PRODUCT_CODE } from './kbong.js';

export const YOUTUBE_OWNER_CHANNELS = Object.freeze([
  // 실사례 Xj9usm-lkxw(2026-07-02)를 포함하도록 기존 소유 채널은 최초 60일 창으로 본다.
  // 신규 위성 OAuth 채널은 비용 스파이크를 막기 위해 기본 14일로 시작한다.
  { name: '먹짱언니', channelId: 'UCxfjcCvRPOPzo6PeAttO4Dg', channelCategory: '소유 YouTube', lookbackDays: 60 },
  { name: '썰푸는앵무새', channelId: 'UCQKpvEBNiMBrGzI2f2tAFeA', channelCategory: '소유 YouTube', lookbackDays: 60 },
  ...YOUTUBE_SATELLITE_CHANNELS.map(({ name, channelId }) => ({
    name,
    channelId,
    channelCategory: '위성채널',
    lookbackDays: 14,
  })),
]);

export const YOUTUBE_BRAND_HOSTILITY_CHANNEL_IDS = new Set([
  'UCxfjcCvRPOPzo6PeAttO4Dg', // 먹짱언니
  'UCQKpvEBNiMBrGzI2f2tAFeA', // 썰푸는앵무새
]);

// 특정 소유 영상은 제목에 제품 키워드가 없어 기본값(JD)로 떨어진다. 대표님이 담당을 지정한
// 영상은 여기서 상품군을 고정해 담당자(assigneeForTarget)와 데일리 스레드(productLabel)를
// 함께 옮긴다. 예: 제과 → productGroup 'jg' → 담당 모현진 + [제과] 인지 광고 스레드.
// 2026-09-11 대표님 지정: 썰푸는앵무새 '쓰형 맛피아 건물주3/4 0904' 2건 → 제과.
export const YOUTUBE_OWNER_VIDEO_PRODUCT_OVERRIDES = Object.freeze({
  m08ivgAEkYY: '제과', // 쓰형 맛피아 건물주3 0904
  W2PR9iMlfYw: '제과', // 쓰형 맛피아 건물주4 0904
  // 먹는김에 '카라멜 1톤…' 2편: 제목·설명에 상품 없고 연결된 Google Ads 캠페인에도 없음 → 사용자 확인 제과(10-30).
  L_gjhYRNS9E: '제과',
  '3ZDNLKuVFsw': '제과',
  // 먹는김에 '먹방 하나로 30억뷰 찍은 떵개 근황' 3편: 제목에 상품 없어 쫀득바 폴백 → 사용자 확인 바치케(11-23).
  b7F8GZEogAA: 'P바치',
  c2FmxxEEj0c: 'P바치',
  aaHgbGl0U_k: 'P바치',
  // 같은 떵개 바치케 캠페인(10-23 업로드, 먹는김에·먹짱언니) — 사용자 확인 전부 바치케(11-24).
  // 위성·썰박스의 떵개 소재 영상(남의 콘텐츠)은 대상 아님 → 제목 규칙 대신 영상 ID로 고정.
  // '떵개 영향력 무엇'
  _Ffwlr65FH4: 'P바치',
  jwRCD6ZWtIM: 'P바치',
  rivFLAXkHdQ: 'P바치',
  'A3L-v7m3V10': 'P바치',
  ehpHVG3Tw_E: 'P바치',
  qk_21witOXk: 'P바치',
  // '떵개 영향력 생각보다 대단한데'
  cVGzQIOMcEU: 'P바치',
  lOrcpQd6Whw: 'P바치',
  lWHxzaX0FwA: 'P바치',
  p_ucJlreI5Y: 'P바치',
  UbkGwedl3vA: 'P바치',
  VNDua1njj9A: 'P바치',
  // '떵개가 먹고 난리난 이것'
  KkqNDn5AA6c: 'P바치',
  DZo1pUP0T5k: 'P바치',
  zfSUA6jBgRY: 'P바치',
});

const DAY_MS = 24 * 60 * 60 * 1000;
const RISK_EXCLUDED_DECISIONS = new Set(['false_positive', 'ignore', 'unhide', 'approve']);

function required(env, name) {
  const value = String(env[name] || '').trim();
  if (!value) throw new Error(`Missing environment variable: ${name}`);
  return value;
}

function positiveInt(value, fallback, max = Number.MAX_SAFE_INTEGER) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0) return fallback;
  return Math.min(max, Math.floor(parsed));
}

function nonnegativeInt(value, fallback, max = Number.MAX_SAFE_INTEGER) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed < 0) return fallback;
  return Math.min(max, Math.floor(parsed));
}

function positiveNumber(value, fallback, max = Number.MAX_SAFE_INTEGER) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0) return fallback;
  return Math.min(max, parsed);
}

function csvSet(value) {
  return new Set(String(value || '').split(',').map((item) => item.trim()).filter(Boolean));
}

function parseExtraChannels(raw) {
  if (!String(raw || '').trim()) return [];
  const parsed = JSON.parse(String(raw));
  if (!Array.isArray(parsed)) throw new Error('YOUTUBE_OWNER_CHANNELS_JSON must be an array');
  return parsed.map((row) => ({
    name: String(row?.name || '').trim(),
    channelId: String(row?.channelId || '').trim(),
    channelCategory: String(row?.channelCategory || '소유 YouTube').trim(),
    lookbackDays: positiveInt(row?.lookbackDays, 14, 90),
  })).filter((row) => row.channelId);
}

function uniqueChannels(channels) {
  const byId = new Map();
  for (const channel of channels) {
    if (!channel.channelId || byId.has(channel.channelId)) continue;
    byId.set(channel.channelId, channel);
  }
  return [...byId.values()];
}

export function loadYouTubeOwnerChannelConfig(env = process.env, now = Date.now()) {
  const base = loadMetaAdsConfig(env, now);
  const satellite = String(env.SLACK_ASSIGNEE_SATELLITE || '').trim();
  return {
    ...base,
    googleAdsClientId: required(env, 'GOOGLE_ADS_CLIENT_ID'),
    googleAdsClientSecret: required(env, 'GOOGLE_ADS_CLIENT_SECRET'),
    youtubeApiBase: String(env.YOUTUBE_API_BASE || 'https://www.googleapis.com/youtube/v3').trim().replace(/\/$/, ''),
    youtubeAdsMaxThreadPages: positiveInt(env.YOUTUBE_OWNER_MAX_THREAD_PAGES, 10, 100),
    youtubeAdsMaxReplyPages: positiveInt(env.YOUTUBE_OWNER_MAX_REPLY_PAGES, 100, 100),
    youtubeOwnerQuickMaxThreadPages: positiveInt(env.YOUTUBE_OWNER_QUICK_MAX_THREAD_PAGES, 4, 10),
    youtubeOwnerDeepMaxThreadPages: positiveInt(env.YOUTUBE_OWNER_DEEP_MAX_THREAD_PAGES, 100, 100),
    youtubeOwnerHighCommentThreshold: positiveInt(env.YOUTUBE_OWNER_HIGH_COMMENT_THRESHOLD, 200, 100_000),
    youtubeOwnerHighCommentRescanHours: positiveInt(env.YOUTUBE_OWNER_HIGH_COMMENT_RESCAN_HOURS, 24, 168),
    // 통계상 댓글수가 이만큼 급증하면 24시간 cadence를 기다리지 않고 즉시 전수 딥스캔한다.
    youtubeOwnerSpikeCommentDelta: positiveInt(env.YOUTUBE_OWNER_SPIKE_COMMENT_DELTA, 25, 100_000),
    // 숨김으로 공개 commentCount가 내려가면 신규 댓글 유입과 상쇄돼 델타가 0이 될 수 있다.
    // 최근 악플 영상은 3시간, 과거 악플 누적 영상은 하루 주기로만 재확인해 이 구멍을
    // 막되 전체 소유 영상을 매번 읽는 비용은 피한다.
    youtubeOwnerRiskLookbackDays: positiveInt(env.YOUTUBE_OWNER_RISK_LOOKBACK_DAYS, 60, 90),
    youtubeOwnerRecentNegativeDays: positiveInt(env.YOUTUBE_OWNER_RECENT_NEGATIVE_DAYS, 7, 30),
    youtubeOwnerRecentNegativeRescanHours: positiveNumber(env.YOUTUBE_OWNER_RECENT_NEGATIVE_RESCAN_HOURS, 3, 24),
    youtubeOwnerHistoricalNegativeThreshold: positiveInt(env.YOUTUBE_OWNER_HISTORICAL_NEGATIVE_THRESHOLD, 5, 10_000),
    youtubeOwnerHistoricalNegativeRescanHours: positiveNumber(env.YOUTUBE_OWNER_HISTORICAL_NEGATIVE_RESCAN_HOURS, 24, 168),
    youtubeOwnerForceVideoIds: csvSet(env.YOUTUBE_OWNER_FORCE_VIDEO_IDS),
    youtubeOwnerForceReclassify: String(env.YOUTUBE_OWNER_FORCE_RECLASSIFY || 'false').toLowerCase() === 'true',
    youtubeOwnerLookbackDays: positiveInt(env.YOUTUBE_OWNER_LOOKBACK_DAYS, 14, 90),
    youtubeOwnerMaxUploadPages: positiveInt(env.YOUTUBE_OWNER_MAX_UPLOAD_PAGES, 10, 100),
    youtubeOwnerDefaultProductName: String(env.YOUTUBE_OWNER_DEFAULT_PRODUCT_NAME || 'JD').trim(),
    youtubeOwnerAlertDelayMs: nonnegativeInt(env.YOUTUBE_OWNER_ALERT_DELAY_MS, 1100, 10_000),
    youtubeOwnerAutoHide: String(env.YOUTUBE_OWNER_CHANNEL_AUTO_HIDE || 'true').toLowerCase() !== 'false',
    youtubeOwnerOverloadNegativeCount: positiveInt(env.YOUTUBE_OWNER_OVERLOAD_NEGATIVE_COUNT, 20, 10_000),
    youtubeOwnerOverloadRatioPercent: positiveNumber(env.YOUTUBE_OWNER_OVERLOAD_RATIO_PERCENT, 40, 100),
    youtubeOwnerOverloadMinComments: positiveInt(env.YOUTUBE_OWNER_OVERLOAD_MIN_COMMENTS, 10, 10_000),
    youtubeOwnerOverloadCooldownHours: positiveNumber(env.YOUTUBE_OWNER_OVERLOAD_COOLDOWN_HOURS, 24, 168),
    youtubeOwnerCoverageAlertCooldownHours: positiveNumber(
      env.YOUTUBE_OWNER_COVERAGE_ALERT_COOLDOWN_HOURS,
      168,
      24 * 30,
    ),
    youtubeOwnerChannels: uniqueChannels([
      ...YOUTUBE_OWNER_CHANNELS,
      ...parseExtraChannels(env.YOUTUBE_OWNER_CHANNELS_JSON),
    ]),
    managedChannelCategories: ['위성채널', '소유 YouTube'],
    // 담당자는 base(loadMetaAdsConfig = loadSlackAssignees 단일 정본) 그대로 쓴다.
    // ⚠️ 전엔 jd를 { satellite }로 통째 덮어써 jd.primary(김바다)가 사라졌다 → 새벽 소유채널 실행이
    // 그날 '[쫀득바] 인지 광고' 스레드를 먼저 만들면 awareness 폴백(황경원)으로 태그(2026-10-16 등 반복).
    // 위성 폴백(jd.satellite 없으면 base satellite)은 assigneeForTarget이 이미 처리한다.
    slackAssignees: {
      ...base.slackAssignees,
      satellite: base.slackAssignees?.satellite || satellite,
    },
  };
}

function headers(config, extra = {}) {
  return { apikey: config.supabaseKey, Authorization: `Bearer ${config.supabaseKey}`, ...extra };
}

async function youtubeJson(config, pathname, query, accessToken, fetchImpl) {
  const url = new URL(`${config.youtubeApiBase}/${pathname}`);
  for (const [key, value] of Object.entries(query || {})) {
    if (value == null || value === '') continue;
    url.searchParams.set(key, String(value));
  }
  const response = await fetchImpl(url, { headers: { Authorization: `Bearer ${accessToken}` } });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) {
    const reasons = (payload?.error?.errors || []).map((item) => item.reason).filter(Boolean);
    const error = new Error(`YouTube ${pathname} failed (${response.status})${reasons.length ? `: ${reasons.join(',')}` : ''}`);
    error.status = response.status;
    error.reasons = reasons;
    throw error;
  }
  return payload;
}

function chunks(values, size) {
  const out = [];
  for (let index = 0; index < values.length; index += size) out.push(values.slice(index, index + size));
  return out;
}

// PostgREST는 limit을 크게 줘도 서버 상한(1,000행)에서 조용히 자른다. 11-05 상태표 1,758행 중 1,000행만 읽혀
// 나머지 758개 영상이 매 회차 '처음 보는 영상'(first-scan)으로 전체 재스캔돼 quota를 태웠다 → 고유 정렬키로 페이지를 넘긴다.
export async function loadOwnerVideoStates(config, fetchImpl = fetch) {
  const states = new Map();
  for (let offset = 0; ; offset += 1000) {
    const response = await fetchImpl(
      `${config.supabaseUrl}/rest/v1/youtube_owner_video_state?select=channel_id,video_id,comment_count,last_scanned_count,last_scanned_at&order=channel_id.asc,video_id.asc&offset=${offset}&limit=1000`,
      { headers: headers(config) },
    );
    if (!response.ok) {
      throw new Error(`YouTube owner state GET failed (${response.status}); run supabase/008_youtube_owner_video_state.sql`);
    }
    const rows = await response.json();
    for (const row of rows || []) states.set(String(row.video_id), row);
    if (!Array.isArray(rows) || rows.length < 1000) break;
  }
  return states;
}

// 같은 (channel_id, video_id)가 한 배열에 두 번 들어가면 Postgres가 ON CONFLICT DO UPDATE 전체를
// 거부한다(cardinality_violation → PostgREST 500). 업로드 목록을 페이지로 읽는 사이 새 영상이
// 올라오면 같은 영상이 두 페이지에 걸쳐 잡힐 수 있다. 마지막 행을 남기고 합친다.
export function dedupeOwnerStateRows(rows) {
  const byKey = new Map();
  for (const row of rows || []) {
    byKey.set(`${String(row?.channel_id || '').trim()}\u001f${String(row?.video_id || '').trim()}`, row);
  }
  return [...byKey.values()];
}

export async function saveOwnerVideoStates(config, inputRows, fetchImpl = fetch) {
  const rows = dedupeOwnerStateRows(inputRows);
  if (rows.length < (inputRows || []).length) {
    console.error(`[youtube-owner-channel] state 중복 ${inputRows.length - rows.length}행 병합 후 저장`);
  }
  if (!rows.length) return 0;
  const response = await fetchImpl(
    `${config.supabaseUrl}/rest/v1/youtube_owner_video_state?on_conflict=channel_id,video_id`,
    {
      method: 'POST',
      headers: headers(config, {
        'Content-Type': 'application/json',
        Prefer: 'resolution=merge-duplicates,return=minimal',
      }),
      body: JSON.stringify(rows),
    },
  );
  if (!response.ok) {
    // 상태 행에는 댓글 원문이 없다(영상 ID·제목·카운트). 원인 진단용으로 PostgREST 오류 본문을 남긴다.
    const detail = typeof response.text === 'function' ? await response.text().catch(() => '') : '';
    throw new Error(`YouTube owner state UPSERT failed (${response.status})${detail ? `: ${String(detail).replace(/\s+/g, ' ').slice(0, 300)}` : ''}`);
  }
  return rows.length;
}

export async function loadOwnerVideoRiskSignals(config, fetchImpl = fetch, now = Date.now()) {
  const cutoff = new Date(now - config.youtubeOwnerRiskLookbackDays * DAY_MS).toISOString();
  const signals = new Map();
  for (let offset = 0; ; offset += 1000) {
    const url = new URL(`${config.supabaseUrl}/rest/v1/negative_comment_alerts`);
    url.searchParams.set('select', 'post_url,alerted_at,review_decision');
    url.searchParams.set('platform', 'eq.youtube');
    url.searchParams.set('alerted_at', `gte.${cutoff}`);
    url.searchParams.set('order', 'alerted_at.asc');
    url.searchParams.set('offset', String(offset));
    url.searchParams.set('limit', '1000');
    const response = await fetchImpl(url, { headers: headers(config) });
    if (!response.ok) throw new Error(`YouTube owner risk GET failed (${response.status})`);
    const rows = await response.json();
    for (const row of rows) {
      if (RISK_EXCLUDED_DECISIONS.has(String(row.review_decision || '').trim().toLowerCase())) continue;
      const key = extractPostKey(row.post_url);
      if (!key?.startsWith('yt:')) continue;
      const videoId = key.slice(3);
      const previous = signals.get(videoId) || { alertCount: 0, lastAlertAt: null };
      const alertedAt = Date.parse(row.alerted_at || '');
      signals.set(videoId, {
        alertCount: previous.alertCount + 1,
        lastAlertAt: Number.isFinite(alertedAt)
          ? new Date(Math.max(alertedAt, Date.parse(previous.lastAlertAt || '') || 0)).toISOString()
          : previous.lastAlertAt,
      });
    }
    if (rows.length < 1000) break;
  }
  return signals;
}

// 12-18: 소유채널 영상을 광고 소재로 쓰면 제목엔 상품이 없다(예 '안성재도 인정한 철가방 요리사'=크봉 광고).
// 매일 재감사는 Google Ads 소재명으로 상품을 알지만(크봉 35·파인트 4 등), 15분 감시·보류 요약·과부하 카드는
// 제목만 봐서 쫀득바(JD)로 새 담당이 틀렸다(크봉 인지영상이 윤성미 대신 오형선). → 재감사가 '영상→광고 상품'
// 목록을 저장하고, 소유채널 실행은 시작할 때 읽어 이 함수가 제목보다 먼저 쓴다.
// 저장 자리: gas_target_cache의 id=2 행(jsonb 한 칸, 새 테이블 없이). GAS 캐시는 id=1만 읽는다.
export const OWNER_VIDEO_PRODUCT_CACHE_ID = 2;
const ownerVideoAdProducts = new Map();

export function setOwnerVideoAdProducts(entries) {
  ownerVideoAdProducts.clear();
  for (const [videoId, product] of Object.entries(entries || {})) {
    const id = String(videoId || '').trim();
    const code = String(product || '').trim();
    if (id && code) ownerVideoAdProducts.set(id, code);
  }
  return ownerVideoAdProducts.size;
}

// 실패해도 실행은 계속(제목 추론 = 예전 동작). 반환: 읽은 영상 수(실패 시 -1).
export async function loadOwnerVideoAdProducts(config, fetchImpl = fetch) {
  try {
    const response = await fetchImpl(
      `${config.supabaseUrl}/rest/v1/gas_target_cache?id=eq.${OWNER_VIDEO_PRODUCT_CACHE_ID}&select=targets,fetched_at`,
      { headers: { apikey: config.supabaseKey, Authorization: `Bearer ${config.supabaseKey}` } },
    );
    if (!response?.ok) throw new Error(`HTTP ${response?.status}`);
    const rows = await response.json();
    const targets = Array.isArray(rows) ? rows[0]?.targets : null;
    if (!targets || typeof targets !== 'object' || Array.isArray(targets)) { setOwnerVideoAdProducts({}); return 0; }
    return setOwnerVideoAdProducts(targets);
  } catch (error) {
    setOwnerVideoAdProducts({});
    console.error(`[owner-video-products] 광고 상품 목록 읽기 실패 — 제목으로만 추정: ${String(error?.message || error).slice(0, 120)}`);
    return -1;
  }
}

export async function saveOwnerVideoAdProducts(config, entries, fetchImpl = fetch, now = Date.now()) {
  const targets = Object.fromEntries(Object.entries(entries || {}).filter(([id, p]) => String(id).trim() && String(p || '').trim()));
  const count = Object.keys(targets).length;
  if (!count) return 0; // 조회 실패·빈 결과로 좋은 목록을 지우지 않는다.
  const response = await fetchImpl(`${config.supabaseUrl}/rest/v1/gas_target_cache?on_conflict=id`, {
    method: 'POST',
    headers: { apikey: config.supabaseKey, Authorization: `Bearer ${config.supabaseKey}`, 'Content-Type': 'application/json', Prefer: 'resolution=merge-duplicates,return=minimal' },
    body: JSON.stringify([{ id: OWNER_VIDEO_PRODUCT_CACHE_ID, targets, count, fetched_at: new Date(now).toISOString() }]),
  });
  if (!response?.ok) throw new Error(`광고 상품 목록 저장 실패(HTTP ${response?.status})`);
  return count;
}

export function inferOwnerVideoProduct(video, fallback = 'JD') {
  // 크봉 단어(크봉·봉봉·BB바/말/초)가 제목·설명에 있으면 무조건 크봉(11-25 사용자 지정) — 영상별 지정보다도 먼저.
  if (isKbongText(video?.snippet?.title, video?.snippet?.description)) return KBONG_PRODUCT_CODE;
  // 영상별 지정 상품군이 있으면 제목 키워드 추론보다 우선한다(대표님 담당 지정 라우팅).
  const videoId = String(video?.id || '').trim();
  if (videoId && YOUTUBE_OWNER_VIDEO_PRODUCT_OVERRIDES[videoId]) {
    return YOUTUBE_OWNER_VIDEO_PRODUCT_OVERRIDES[videoId];
  }
  // 광고 소재명으로 확정된 상품(재감사가 저장) — 제목 키워드보다 정확하다.
  if (videoId && ownerVideoAdProducts.has(videoId)) return ownerVideoAdProducts.get(videoId);
  const text = `${video?.snippet?.title || ''} ${video?.snippet?.description || ''}`.toLowerCase();
  // 대표님 지정: 맛피아·감자스틱은 제과다. 영상별 override 2건 외에도 제목/설명에
  // 맛피아·감자스틱이 있으면 빙과(JD) 폴백으로 새지 않게 제과로 고정한다.
  if (/맛피아|감자스틱/i.test(text)) return '제과';
  // 광고 소재명 제목(예: '[26.10]…새우깡제친_main…_261029_제과_김하영')은 상품명 없이 '제과'만 적힌다.
  // 10-30 재감사 카드 11장이 이 제목 때문에 쫀득바(JD) 폴백으로 오배정됐다.
  if (/제과|새우깡/i.test(text)) return '제과';
  // 바치케(P바치)는 파인트와 별개 상품군. '떵개가 먹은 바치케 파인트'가 파인트로 새던 것(11-23) → 파인트보다 먼저.
  if (/바치케|p바치/i.test(text)) return 'P바치';
  if (/파인트|p(?:혼|망|딸|애)/i.test(text)) return 'P';
  if (/듬뿍|db(?:혼|망|딸|애)/i.test(text)) return 'DB';
  // 딸기연유 쫀득바(JD딸연) — 12-18 담당 김바다 지정. 쫀득바 일반 규칙보다 먼저.
  if (/딸연|딸기\s*연유/i.test(text)) return 'JD딸연';
  if (/쫀득|멜론바|망고바|jd(?:멜|망|혼|복)/i.test(text)) return 'JD';
  return String(fallback || 'JD').trim() || 'JD';
}

export function ownerChannelTarget(config, channel, channelName, video, videoId, decision) {
  const ownedChannelBrandHostilityScope = YOUTUBE_BRAND_HOSTILITY_CHANNEL_IDS.has(channel.channelId);
  // videos.list(part=statistics)는 댓글이 켜진 0댓글 영상에도 commentCount: "0"을 준다.
  // statistics 응답은 왔지만 그 속성만 없으면 댓글 사용 중지 상태다. statistics 자체가
  // 없으면 부분 응답/조회 이상일 수 있으므로 사용 중지로 단정하지 않는다.
  const commentsDisabled = video?.statistics
    ? !Object.prototype.hasOwnProperty.call(video.statistics, 'commentCount')
    : false;
  return {
    platform: 'youtube',
    url: `https://www.youtube.com/watch?v=${encodeURIComponent(videoId)}`,
    postKey: `yt:${videoId}`,
    channelName,
    channelCategory: channel.channelCategory,
    productName: inferOwnerVideoProduct(video, config.youtubeOwnerDefaultProductName),
    brandName: config.brandContext,
    caption: [video.snippet?.title, video.snippet?.description].filter(Boolean).join(' / '),
    youtubeVideoId: videoId,
    youtubeCommentCount: Number.isFinite(Number(decision?.current)) ? Number(decision.current) : null,
    commentsDisabled,
    ownerChannelId: channel.channelId,
    isManagedAccount: true,
    // 대표님 승인 B 정책은 먹짱언니·썰푸는앵무새에만 적용한다. 위성·협찬·제3자
    // 채널에는 이 플래그를 절대 전달하지 않는다.
    ownedChannelBrandHostilityScope,
    fullContextReview: ownedChannelBrandHostilityScope || decision?.highComment === true,
    bypassClassificationCache: decision?.forceReclassify === true,
  };
}

export function shouldScanOwnerVideo(video, previous, options = {}) {
  const current = Number(video?.statistics?.commentCount);
  if (!Number.isFinite(current) || current < 0) return { due: false, reason: 'no-signal', current: null };
  const videoId = String(video?.id || '').trim();
  const forceVideoIds = options.forceVideoIds instanceof Set ? options.forceVideoIds : new Set();
  if (videoId && forceVideoIds.has(videoId)) {
    return { due: true, reason: 'forced-deep-scan', current, deepScan: true, forceReclassify: options.forceReclassify === true };
  }
  const highComment = current >= Number(options.highCommentThreshold || Number.MAX_SAFE_INTEGER);
  if (!previous) return {
    due: current > 0,
    reason: current > 0 ? 'first-scan' : 'zero-baseline',
    current,
    ...(current > 0 && highComment ? { highComment: true, deepScan: true } : {}),
  };
  const rawLast = previous.last_scanned_count;
  const last = rawLast == null || rawLast === '' ? Number.NaN : Number(rawLast);
  const lastScanned = Date.parse(previous.last_scanned_at || '');
  const cadenceMs = Number(options.highCommentRescanHours || 24) * 60 * 60 * 1000;
  const now = Number(options.now || Date.now());
  const deepDue = highComment && (!Number.isFinite(lastScanned) || now - lastScanned >= cadenceMs);
  const increase = Number.isFinite(last) ? current - last : 0;
  const spike = increase >= Number(options.spikeCommentDelta || Number.MAX_SAFE_INTEGER);
  if (!Number.isFinite(last) || last !== current) return {
    due: true,
    reason: spike ? 'comment-spike' : 'changed',
    current,
    ...(highComment ? { highComment: true } : {}),
    ...(spike ? { spike: true, increase } : {}),
    ...(deepDue || spike ? { deepScan: true } : {}),
  };
  if (highComment) {
    if (deepDue) return { due: true, reason: 'high-comment-cadence', current, highComment: true, deepScan: true };
  }
  const riskSignals = options.riskSignals instanceof Map ? options.riskSignals : new Map();
  const risk = riskSignals.get(videoId);
  if (risk) {
    const lastAlertAt = Date.parse(risk.lastAlertAt || '');
    const recentWindowMs = Number(options.recentNegativeDays || 7) * DAY_MS;
    const isRecent = Number.isFinite(lastAlertAt) && now - lastAlertAt <= recentWindowMs;
    const isHistoricallyHighRisk = Number(risk.alertCount || 0) >= Number(options.historicalNegativeThreshold || 5);
    const riskCadenceHours = isRecent
      ? Number(options.recentNegativeRescanHours || 3)
      : isHistoricallyHighRisk
        ? Number(options.historicalNegativeRescanHours || 24)
        : 0;
    if (riskCadenceHours > 0) {
      const riskDue = !Number.isFinite(lastScanned) || now - lastScanned >= riskCadenceHours * 60 * 60 * 1000;
      if (riskDue) return {
        due: true,
        reason: isRecent ? 'recent-negative-cadence' : 'historical-negative-cadence',
        current,
        riskScan: true,
      };
    }
  }
  return { due: false, reason: 'unchanged', current };
}

// 워크플로 제한이나 개별 API 실패가 생겨도 중요한 영상을 먼저 처리하도록 한다.
// 강제 검사 → 댓글 급증 → 정기 딥 → 위험영상 → 일반 변화 순이며, 같은 등급은 댓글수가 큰 순서다.
export function prioritizeOwnerVideoPlans(plans) {
  const rank = (decision) => {
    if (!decision?.due) return 9;
    if (decision.reason === 'forced-deep-scan') return 0;
    if (decision.spike) return 1;
    if (decision.deepScan) return 2;
    if (decision.riskScan) return 3;
    return 4;
  };
  return [...(plans || [])].sort((a, b) => (
    rank(a.decision) - rank(b.decision)
    || Number(b.decision?.current || 0) - Number(a.decision?.current || 0)
    || String(a.video?.id || '').localeCompare(String(b.video?.id || ''))
  ));
}

export function ownerCommentEvidence(reportedCount, scan = {}) {
  const candidates = [reportedCount, scan.reportedThreadCount, scan.threadCount, scan.comments?.length]
    .map(Number)
    .filter((value) => Number.isFinite(value) && value >= 0);
  return candidates.length ? Math.max(...candidates) : null;
}

export async function fetchRecentOwnerUploads(config, channel, accessToken, fetchImpl = fetch, now = Date.now()) {
  const channelPayload = await youtubeJson(config, 'channels', {
    part: 'id,snippet,contentDetails', id: channel.channelId, maxResults: 1,
  }, accessToken, fetchImpl);
  const actual = (channelPayload.items || []).find((item) => String(item.id) === channel.channelId);
  const uploads = actual?.contentDetails?.relatedPlaylists?.uploads;
  if (!uploads) throw new Error(`Owned channel has no uploads playlist (${channel.channelId})`);

  const lookbackDays = positiveInt(channel.lookbackDays, config.youtubeOwnerLookbackDays, 90);
  const cutoff = now - lookbackDays * DAY_MS;
  const playlistItems = [];
  let pageToken = '';
  for (let page = 0; page < config.youtubeOwnerMaxUploadPages; page += 1) {
    const payload = await youtubeJson(config, 'playlistItems', {
      part: 'id,snippet,contentDetails', playlistId: uploads, maxResults: 50, pageToken,
    }, accessToken, fetchImpl);
    let reachedOld = false;
    for (const item of payload.items || []) {
      const published = Date.parse(item.contentDetails?.videoPublishedAt || item.snippet?.publishedAt || '');
      if (Number.isFinite(published) && published < cutoff) { reachedOld = true; continue; }
      const videoId = String(item.contentDetails?.videoId || item.snippet?.resourceId?.videoId || '');
      if (videoId) playlistItems.push({ videoId, publishedAt: new Date(published || now).toISOString() });
    }
    pageToken = String(payload.nextPageToken || '');
    if (!pageToken || reachedOld) break;
  }

  const details = [];
  for (const batch of chunks(playlistItems, 50)) {
    const payload = await youtubeJson(config, 'videos', {
      part: 'id,snippet,statistics,status', id: batch.map((item) => item.videoId).join(','), maxResults: 50,
    }, accessToken, fetchImpl);
    details.push(...(payload.items || []));
  }
  return {
    channelName: String(actual?.snippet?.title || channel.name || channel.channelId),
    videos: details,
  };
}

function stateRow(channel, video, current, now, scanned, previous = null, preserveScanMarker = false) {
  return {
    channel_id: channel.channelId,
    video_id: String(video.id),
    video_title: String(video.snippet?.title || '').slice(0, 500),
    published_at: String(video.snippet?.publishedAt || new Date(now).toISOString()),
    comment_count: current,
    last_seen_at: new Date(now).toISOString(),
    // PostgREST bulk upsert는 배열 행들의 키 집합이 다르면 400을 낼 수 있다. 변화 없음 행도
    // 직전 스캔 값을 명시해 모든 행을 동일한 완전 스키마로 보낸다.
    last_scanned_count: scanned ? current : Number(previous?.last_scanned_count),
    // 고댓글 영상의 빠른 변화 스캔은 제한된 최신 페이지만 보므로 일일 전수검사 기준시각을
    // 전진시키지 않는다. last_scanned_at은 이 경우 마지막 전수검사 시각으로 유지한다.
    last_scanned_at: scanned
      ? (preserveScanMarker ? (previous?.last_scanned_at || null) : new Date(now).toISOString())
      : (previous?.last_scanned_at || null),
  };
}

export async function collectYouTubeOwnerChannels(config, fetchImpl = fetch, now = Date.now()) {
  const states = await loadOwnerVideoStates(config, fetchImpl);
  let riskSignals = new Map();
  let riskSignalFailure = '';
  try {
    riskSignals = await loadOwnerVideoRiskSignals(config, fetchImpl, now);
  } catch (error) {
    riskSignalFailure = String(error?.message || error);
    console.error(`[youtube-owner-channel:risk-degraded] ${riskSignalFailure}`);
  }
  const storedOwners = await loadYouTubeOwnerTokens(config, fetchImpl);
  const configured = new Map(config.youtubeOwnerChannels.map((channel) => [channel.channelId, channel]));
  const owners = storedOwners.filter((owner) => configured.has(owner.channelId));
  const authenticatedChannelIds = new Set(owners.map((owner) => owner.channelId));
  const missingOAuthChannels = config.youtubeOwnerChannels
    .filter((channel) => !authenticatedChannelIds.has(channel.channelId))
    .map((channel) => ({
      name: channel.name,
      channelId: channel.channelId,
      channelCategory: channel.channelCategory,
    }));
  if (!owners.length) throw new Error('No configured YouTube owner OAuth channels are available');
  const entries = [];
  const trackedTargets = [];
  const stateUpdates = [];
  const allowedVideoIds = new Set();
  // 과부하 후보의 댓글 사용중지 여부를 확정 프로브하려면 소유 채널별 access token이
  // 필요하다. 갱신·검증에 성공한 토큰만 모아 상위 실행부(과부하 루프)에 넘긴다.
  const ownerAccessTokens = new Map();
  const channelFailures = [];
  const counts = {
    ownerTokens: storedOwners.length,
    // configuredOwners는 기존 소비자 호환을 위해 '인증되어 실제 실행 가능한 채널 수' 의미를 유지한다.
    configuredOwners: owners.length,
    totalConfiguredChannels: config.youtubeOwnerChannels.length,
    authenticatedChannels: owners.length,
    missingOAuthChannels,
    channels: 0,
    videos: 0,
    due: 0,
    deepDue: 0,
    spikeDue: 0,
    paginationDeepDue: 0,
    riskDue: 0,
    unchanged: 0,
    zeroBaseline: 0,
    noSignal: 0,
    comments: 0,
    authRefreshes: 0,
  };

  for (const owner of owners) {
    const channel = configured.get(owner.channelId);
    let ownerAuth = null;
    try {
      const accessToken = await refreshAndVerifyOwner(config, owner, fetchImpl);
      ownerAccessTokens.set(owner.channelId, accessToken);
      // 이 채널의 YouTube 호출은 401 시 토큰 재발급+1회 재시도하는 fetch로 보낸다(ownerAuthRetryFetch 주석).
      ownerAuth = ownerAuthRetryFetch(config, owner, accessToken, fetchImpl);
      const channelFetch = ownerAuth.fetch;
      const collected = await fetchRecentOwnerUploads(config, channel, accessToken, channelFetch, now);
      counts.channels += 1;
      counts.videos += collected.videos.length;
      const plans = prioritizeOwnerVideoPlans(collected.videos.map((video) => {
        const videoId = String(video.id || '');
        const previous = states.get(videoId);
        const decision = shouldScanOwnerVideo(video, previous, {
          now,
          forceVideoIds: config.youtubeOwnerForceVideoIds,
          forceReclassify: config.youtubeOwnerForceReclassify,
          highCommentThreshold: config.youtubeOwnerHighCommentThreshold,
          highCommentRescanHours: config.youtubeOwnerHighCommentRescanHours,
          spikeCommentDelta: config.youtubeOwnerSpikeCommentDelta,
          riskSignals,
          recentNegativeDays: config.youtubeOwnerRecentNegativeDays,
          recentNegativeRescanHours: config.youtubeOwnerRecentNegativeRescanHours,
          historicalNegativeThreshold: config.youtubeOwnerHistoricalNegativeThreshold,
          historicalNegativeRescanHours: config.youtubeOwnerHistoricalNegativeRescanHours,
        });
        return { video, videoId, previous, decision };
      }));
      for (const plan of plans) {
        const { video, videoId, previous, decision } = plan;
        if (!videoId) continue;
        allowedVideoIds.add(videoId);
        // 과부하 평가는 이번 회차에 댓글 본문을 읽은 영상만이 아니라 감시 중인
        // 모든 소유 영상을 대상으로 한다. 그래야 델타가 없는 오래된 바이럴 영상도
        // 누적 악플 임계에 도달했을 때 알림에서 사라지지 않는다.
        const target = ownerChannelTarget(
          config, channel, collected.channelName, video, videoId, decision,
        );
        trackedTargets.push(target);
        if (decision.reason === 'no-signal') { counts.noSignal += 1; continue; }
        if (decision.reason === 'zero-baseline') {
          counts.zeroBaseline += 1;
          stateUpdates.push(stateRow(channel, video, decision.current, now, true));
          continue;
        }
        if (!decision.due) {
          counts.unchanged += 1;
          stateUpdates.push(stateRow(channel, video, decision.current, now, false, previous));
          continue;
        }
        counts.due += 1;
        if (decision.spike) counts.spikeDue += 1;
        if (decision.riskScan) counts.riskDue += 1;
        let actualDeepScan = decision.deepScan === true;
        const scanConfig = actualDeepScan
          ? { ...config, youtubeAdsMaxThreadPages: config.youtubeOwnerDeepMaxThreadPages }
          : decision.highComment
            ? { ...config, youtubeAdsMaxThreadPages: config.youtubeOwnerQuickMaxThreadPages }
            : config;
        let scan = await fetchYouTubeVideoCommentsWithMeta(scanConfig, videoId, accessToken, channelFetch);
        const observedCount = ownerCommentEvidence(decision.current, scan);
        const statisticsUnderstated = decision.highComment !== true
          && Number.isFinite(observedCount)
          && observedCount >= config.youtubeOwnerHighCommentThreshold;
        if (!actualDeepScan && statisticsUnderstated) {
          actualDeepScan = true;
          counts.paginationDeepDue += 1;
          // 기본 10페이지에서 이미 끝까지 읽었다면 재호출하지 않는다. 잘렸을 때만 100페이지로 이어간다.
          if (scan.truncated) {
            scan = await fetchYouTubeVideoCommentsWithMeta(
              { ...config, youtubeAdsMaxThreadPages: config.youtubeOwnerDeepMaxThreadPages },
              videoId,
              accessToken,
              channelFetch,
            );
          }
        }
        if (actualDeepScan) counts.deepDue += 1;
        const comments = scan.comments;
        // statistics.commentCount가 실측보다 뒤처지면 실측치를 checkpoint로 저장한다.
        // 통계가 따라잡기 전까지 다음 회차에도 변화로 인식되어 재확인되므로 stale 신호에
        // 기대어 신규 댓글을 놓치는 구간을 만들지 않는다.
        const checkpointCount = statisticsUnderstated ? observedCount : decision.current;
        target.youtubeCommentCount = checkpointCount;
        target.fullContextReview = target.ownedChannelBrandHostilityScope
          || decision.highComment === true
          || actualDeepScan;
        counts.comments += comments.length;
        stateUpdates.push(stateRow(
          channel, video, checkpointCount, now, true, previous,
          decision.highComment === true && actualDeepScan !== true,
        ));
        if (!comments.length) continue;
        entries.push({
          target,
          comments,
        });
      }
      // 재발급됐다면 이후 과부하 프로브도 새 토큰을 쓴다.
      ownerAccessTokens.set(owner.channelId, ownerAuth.state.token);
      counts.authRefreshes += ownerAuth.state.refreshes;
      if (ownerAuth.state.events.length) {
        console.error(`[youtube-owner-channel:auth-retry] ${owner.channelId} recovered ${JSON.stringify(ownerAuth.state.events)}`);
      }
    } catch (error) {
      // stage: verify(토큰 검증 channels mine) | collect(수집) — 401 원인 추적용.
      channelFailures.push({
        channelId: owner.channelId,
        error: String(error?.message || error),
        stage: error?.stage || 'collect',
        ...(ownerAuth?.state.events.length ? { authEvents: ownerAuth.state.events } : {}),
      });
    }
  }
  return {
    ...counts,
    entries,
    trackedTargets,
    stateUpdates,
    allowedVideoIds,
    ownerAccessTokens,
    channelFailures,
    riskSignals: riskSignals.size,
    riskSignalFailure,
  };
}
