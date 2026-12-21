// YouTube API quota 계량(11-04 소진 사고): 이 모듈을 불러오는 모든 프로세스의 YouTube 호출을 센다.
import './youtube-quota-meter.js';
function required(env, name) {
  const value = String(env[name] || '').trim();
  if (!value) throw new Error(`Missing environment variable: ${name}`);
  return value;
}

function json(env, name, fallback = {}) {
  const raw = String(env[name] || '').trim();
  if (!raw) return fallback;
  try { return JSON.parse(raw); } catch (error) { throw new Error(`${name} must be valid JSON: ${error.message}`); }
}

function kstDate(ms) {
  return new Date(ms + 9 * 60 * 60 * 1000).toISOString().slice(0, 10);
}

export function scheduledRoutingActive(effectiveDateKst, now = Date.now()) {
  const date = String(effectiveDateKst || '').trim();
  return /^\d{4}-\d{2}-\d{2}$/.test(date) && kstDate(now) >= date;
}

function scheduledAssignee(env, currentName, nextName, active) {
  const current = String(env[currentName] || '').trim();
  const next = String(env[nextName] || '').trim();
  return active && next ? next : current;
}

// Slack 라우팅만 필요한 보조 작업도 메인 감시와 완전히 같은 정본을 쓴다.
// loadConfig를 직접 부르면 GAS/Apify 등 무관한 필수 환경변수까지 요구하므로,
// 담당자 설정을 독립 로더로 분리한다.
// 기한부 임시 담당자: <base>_OVERRIDE = "U…@YYYY-MM-DD" 이면 그 날짜(KST, 당일 포함)까지만
// 임시 담당자를 쓰고, 지나면 코드가 자동으로 기본 담당자로 되돌린다(사람이 되돌리는 걸 잊는 사고 방지).
// 형식이 틀리면 무시하고 기본 담당자를 쓴다.
export function overrideAssignee(env, baseName, now = Date.now()) {
  const base = String(env[baseName] || '').trim();
  const raw = String(env[`${baseName}_OVERRIDE`] || '').trim();
  const match = raw.match(/^(U[A-Z0-9_]+)@(\d{4}-\d{2}-\d{2})$/);
  if (!match) return base;
  return kstDate(now) <= match[2] ? match[1] : base;
}

// SLACK_ASSIGNEE_SPONSORSHIP_CREATORS(JSON 배열) → [{ creator, product, assignee }]. 잘못된 항목은 버린다.
export function parseSponsorshipCreators(raw) {
  let rules;
  try { rules = JSON.parse(String(raw || '[]')); } catch { return []; }
  if (!Array.isArray(rules)) return [];
  return rules
    .map((rule) => ({
      creator: String(rule?.creator || '').trim(),
      product: String(rule?.product || '').trim(),
      assignee: String(rule?.assignee || '').trim(),
    }))
    .filter((rule) => rule.creator && rule.assignee);
}

export function loadSlackAssignees(env = process.env, now = Date.now()) {
  const nextRoutingActive = scheduledRoutingActive(env.SLACK_ROUTING_EFFECTIVE_DATE_KST, now);
  return {
    satellite: String(env.SLACK_ASSIGNEE_SATELLITE || '').trim(),
    // 공통 위성 담당 변경. 파인트·제과는 기존 상품/공통 슬롯을 유지한다.
    satelliteOverride: String(env.SLACK_ASSIGNEE_SATELLITE_OVERRIDE || '').trim(),
    viralBanner: String(env.SLACK_ASSIGNEE_VIRAL_BANNER || '').trim(),
    viralVideoOwned: String(env.SLACK_ASSIGNEE_VIRAL_VIDEO_OWNED || '').trim(),
    other: String(env.SLACK_ASSIGNEE_OTHER || '').trim(),
    owned: String(env.SLACK_ASSIGNEE_OWNED || '').trim(),
    pbachi: overrideAssignee(env, 'SLACK_ASSIGNEE_PBACHI', now), // 바치케(P바치) 전담(12-18~ 권예원, 이전 이재원). _OVERRIDE로 기한부 대체
    // 바치케 협찬 (파워채널/먹스타)·(인플루언서=먹방러) 담당(2026-10-15 먹스타, 2026-11-05 인플루언서 추가: 김보나).
    // 떵개 카드는 sponsorshipCreators가 따로(김유진). 비면 바치케 전담으로.
    pbachiMukstar: String(env.SLACK_ASSIGNEE_PBACHI_MUKSTAR || '').trim(),
    // 바치케 바이럴(배너·영상) 담당(2026-11-05 사용자 지정: 박채현→2026-12-21 한승민). 비면 바치케 전담으로.
    pbachiViral: String(env.SLACK_ASSIGNEE_PBACHI_VIRAL || '').trim(),
    // 특정 크리에이터 × 상품의 협찬 '카드'만 다른 담당자로 태그(부모 스레드 담당은 그대로).
    // 형식: [{"creator":"떵개","product":"P바치","assignee":"U…"}] — 2026-11-03: 떵개의 바치케 협찬만 김유진.
    // creator는 채널명 포함 매칭(공백 무시), product는 상품군 일치(생략하면 전 상품). 파싱 실패=규칙 없음.
    sponsorshipCreators: parseSponsorshipCreators(env.SLACK_ASSIGNEE_SPONSORSHIP_CREATORS),
    awareness: scheduledAssignee(env, 'SLACK_ASSIGNEE_AWARENESS', 'SLACK_ASSIGNEE_AWARENESS_NEXT', nextRoutingActive),
    sponsorship: String(env.SLACK_ASSIGNEE_SPONSORSHIP || '').trim(),
    jd: {
      // 쫀득바: 바이럴·인지 전용 담당, 협찬과 기타는 대표 담당(primary).
      primary: String(env.SLACK_ASSIGNEE_JD_PRIMARY || '').trim(),
      viral: String(env.SLACK_ASSIGNEE_JD_VIRAL || '').trim(),
      awareness: String(env.SLACK_ASSIGNEE_JD_AWARENESS || '').trim(),
      satellite: scheduledAssignee(env, 'SLACK_ASSIGNEE_JD_SATELLITE', 'SLACK_ASSIGNEE_JD_SATELLITE_NEXT', nextRoutingActive),
    },
    p: {
      viralBanner: String(env.SLACK_ASSIGNEE_P_VIRAL_BANNER || '').trim(),
      viralVideo: String(env.SLACK_ASSIGNEE_P_VIRAL_VIDEO || '').trim(),
      powerChannel: String(env.SLACK_ASSIGNEE_P_POWER_CHANNEL || '').trim(),
      sponsorship: String(env.SLACK_ASSIGNEE_P_SPONSORSHIP || '').trim(),
      awareness: String(env.SLACK_ASSIGNEE_P_AWARENESS || '').trim(),
      ownedYoutube: String(env.SLACK_ASSIGNEE_P_OWNED_YOUTUBE || '').trim(),
      // 파인트 인지광고·소유YouTube 카드에 주담당(awareness/ownedYoutube)과 함께 태그할 추가 담당(쉼표 구분).
      // 부모 스레드는 주담당 1명만 쓴다(제과 jg.additional과 같은 규칙).
      additional: String(env.SLACK_ASSIGNEE_P_ADDITIONAL || '')
        .split(',').map((value) => value.trim()).filter(Boolean),
    },
    jg: {
      primary: String(env.SLACK_ASSIGNEE_JG_PRIMARY || '').trim(),
      additional: String(env.SLACK_ASSIGNEE_JG_ADDITIONAL || '')
        .split(',').map((value) => value.trim()).filter(Boolean),
    },
    // 크봉(판정=src/kbong.js): 지정 카테고리 외에는 대표 담당(12-18~ 권예원, 이전 이재원).
    // additional은 전담 카테고리가 아닌 일반 카드에만 함께 태그한다.
    bb: {
      primary: String(env.SLACK_ASSIGNEE_BB_PRIMARY || '').trim(),
      sponsorship: String(env.SLACK_ASSIGNEE_BB_SPONSORSHIP || '').trim(),
      viralBanner: String(env.SLACK_ASSIGNEE_BB_VIRAL_BANNER || '').trim(),
      viralVideo: String(env.SLACK_ASSIGNEE_BB_VIRAL_VIDEO || '').trim(),
      awareness: String(env.SLACK_ASSIGNEE_BB_AWARENESS || '').trim(),
      additional: String(env.SLACK_ASSIGNEE_BB_ADDITIONAL || '')
        .split(',').map((value) => value.trim()).filter(Boolean),
    },
  };
}

export function loadConfig(env = process.env, now = Date.now()) {
  return {
    gasWebAppUrl: required(env, 'GAS_WEB_APP_URL'),
    gasVerifyToken: required(env, 'GAS_VERIFY_TOKEN'),
    apifyApiToken: required(env, 'APIFY_API_TOKEN'),
    slackChannelId: String(env.SLACK_CHANNEL_ID || 'C0BHD9S69JA').trim(),
    slackBotToken: String(env.SLACK_BOT_TOKEN || '').trim(),
    slackSigningSecret: String(env.SLACK_SIGNING_SECRET || '').trim(),
    slackAssignees: loadSlackAssignees(env, now),
    // 이름→Slack ID 맵(META_AD_VIDEO_ASSIGNEES). 바이럴 카드 소재명에서 제작자 추출·태그용. 파싱 실패=빈 맵.
    videoAssignees: (() => { try { const m = JSON.parse(env.META_AD_VIDEO_ASSIGNEES || '{}'); return (m && typeof m === 'object') ? m : {}; } catch { return {}; } })(),
    supabaseUrl: String(env.SUPABASE_URL || '').trim().replace(/\/$/, ''),
    supabaseKey: String(env.SUPABASE_SERVICE_ROLE_KEY || '').trim(),
    // 첫 배포 기본은 shadow: RPC와 기존 전량 조회를 비교하되 기존 결과만 사용한다.
    // 검증 뒤 optimized로 전환해도 RPC 미배포·장애 시 delta.js가 즉시 전량 조회로 fallback한다.
    monitorTargetStateMode: ['legacy', 'shadow', 'optimized'].includes(
      String(env.MONITOR_TARGET_STATE_MODE || 'shadow').trim().toLowerCase(),
    ) ? String(env.MONITOR_TARGET_STATE_MODE || 'shadow').trim().toLowerCase() : 'shadow',
    googleAdsClientId: String(env.GOOGLE_ADS_CLIENT_ID || '').trim(),
    googleAdsClientSecret: String(env.GOOGLE_ADS_CLIENT_SECRET || '').trim(),
    youtubeApiBase: String(env.YOUTUBE_API_BASE || 'https://www.googleapis.com/youtube/v3').trim().replace(/\/$/, ''),
    youtubeSatelliteAutoHide: String(env.YOUTUBE_SATELLITE_AUTO_HIDE || 'false').toLowerCase() === 'true',
    deltaEnabled: String(env.DELTA_ENABLED || 'true').toLowerCase() !== 'false',
    // 감시 대상은 전부 라라스윗 협찬 게시물이므로, 브랜드 컨텍스트를 부여해
    // classify의 entity 게이트가 브랜드 관련 부정댓글을 놓치지 않게 한다.
    brandContext: String(env.BRAND_CONTEXT || '라라스윗').trim(),
    // 업로드 후 N일이 지나면 댓글 트래킹 중단(사용자 지시: 7일).
    trackingDays: Number(env.TRACKING_DAYS || 7),
    // LLM 분류(의미 기반). 기본은 Gemini 무료 티어 단독, 실패분은 보류 후 다음 회차 재분류.
    // 폴백 공급자는 LLM_FALLBACK_PROVIDER로 명시할 때만(Anthropic 크레딧 미충전, 2026-10-14).
    // 알림 카드 발송 최소 간격(slack.js paceSlackPost). Slack 채널 게시 ≈초당 1건 권장.
    slackPostMinIntervalMs: Math.max(0, Number(env.SLACK_POST_MIN_INTERVAL_MS ?? 1100) || 0),
    llmProvider: String(env.LLM_PROVIDER || 'gemini').trim().toLowerCase(),
    llmFallbackProvider: String(env.LLM_FALLBACK_PROVIDER || '').trim().toLowerCase(),
    geminiKey: String(env.GEMINI_API_KEY || '').trim(),
    geminiModel: String(env.GEMINI_MODEL || 'gemini-3.1-flash-lite').trim(),
    geminiRequestIntervalMs: Math.max(0, Number(env.GEMINI_REQUEST_INTERVAL_MS || 1500)),
    geminiRetryBaseMs: Math.max(0, Number(env.GEMINI_RETRY_BASE_MS || 1000)),
    geminiMaxAttempts: Math.max(1, Math.min(5, Number(env.GEMINI_MAX_ATTEMPTS || 4))),
    // 무료 Gemini 500 RPD를 대량 재처리가 독점하지 않도록 rolling 24h 예산을 둔다.
    // bulk(수동·백필)는 300회까지만, 전체는 480회까지만 선점해 정기 감시용 여유를 남긴다.
    geminiQuotaClass: String(env.GEMINI_QUOTA_CLASS || 'live').trim().toLowerCase() === 'bulk' ? 'bulk' : 'live',
    geminiRollingRequestBudget: Math.max(1, Number(env.GEMINI_ROLLING_REQUEST_BUDGET || 480)),
    geminiBulkRollingRequestBudget: Math.max(1, Number(env.GEMINI_BULK_ROLLING_REQUEST_BUDGET || 300)),
    geminiQuotaWindowHours: Math.max(1, Number(env.GEMINI_QUOTA_WINDOW_HOURS || 24)),
    anthropicKey: String(env.ANTHROPIC_API_KEY || '').trim(),
    anthropicModel: String(env.ANTHROPIC_MODEL || 'claude-haiku-4-5-20251001').trim(),
    // A안(소유채널 브랜드 지목 승격): 1차(약한 Gemini)가 정상으로 본 '브랜드/제품 직접 언급' 소유
    // 댓글만 이 '강한 모델'로 2차 판정한다. 비어 있으면 승격 비활성(기본). 모델명 접두어로 공급자를
    // 추론한다(claude*→Anthropic, gemini*→Gemini). ⚠️Anthropic 모델은 계정 크레딧이 있어야 작동한다.
    ownedBrandEscalationModel: String(env.OWNED_BRAND_ESCALATION_MODEL || '').trim(),
    // 강한 모델 묶음이 503 등으로 실패하면 이만큼 쉬고 실패 묶음만 1회 재시도(0=즉시). 11-12 공개 재감사 degraded.
    ownedEscalationRetryPauseMs: Math.max(0, Math.min(60_000, Number(env.OWNED_ESCALATION_RETRY_PAUSE_MS ?? 20_000))),
    llmFailureThreshold: Math.max(1, Number(env.LLM_FAILURE_THRESHOLD || 3)),
    llmFailureAlertCooldownHours: Math.max(1, Number(env.LLM_FAILURE_ALERT_COOLDOWN_HOURS || 12)),
    sourceSpreadsheetId: String(env.SOURCE_SPREADSHEET_ID || '10WpAQU9TAsi3hRZ3ELvcQYj7Z228ILXfF6BUGz495Ak').trim(),
    sourceSheetName: String(env.SOURCE_SHEET_NAME || '콘텐츠 대시보드 연동').trim(),
    excludedChannelCategory: String(env.EXCLUDED_CHANNEL_CATEGORY || '무상시딩').trim(),
    managedChannelCategories: String(env.MANAGED_CHANNEL_CATEGORIES || '온드미디어,위성채널').split(',').map((value) => value.trim()).filter(Boolean),
    // GAS에서 evergreen(온드/위성) 보조 상한으로 쓰인다. 낮으면 전체 대상이 조용히 잘린다.
    targetBatchSize: Number(env.TARGET_BATCH_SIZE || 2000),
    // Apps Script가 간헐적으로 HTML 오류 페이지를 반환해도 한 회차 안에서 회복한다.
    gasFetchRetries: Number(env.GAS_FETCH_RETRIES || 8),
    notFoundSkipThreshold: Number(env.NOT_FOUND_SKIP_THRESHOLD || 2), // not_found 연속 N회 이상=죽은 링크로 보고 알림 제외
    firstScanLimit: Number(env.FIRST_SCAN_LIMIT || 60),
    noSignalScanLimit: Number(env.NO_SIGNAL_SCAN_LIMIT || 20),
    deepScanLimit: Number(env.DEEP_SCAN_LIMIT || 15),
    deepScanCommentThreshold: Number(env.DEEP_SCAN_COMMENT_THRESHOLD || 10),
    deepScanRecentCommentThreshold: Number(env.DEEP_SCAN_RECENT_COMMENT_THRESHOLD || 5),
    deepScanCommentLimit: Number(env.DEEP_SCAN_COMMENT_LIMIT || 100),
    pollIntervalMs: Number(env.APIFY_POLL_INTERVAL_MS || 5000),
    runTimeoutMs: Number(env.APIFY_RUN_TIMEOUT_MS || 600000),
    // 위성 TikTok 대량 도입 시 단일 actor 10분 초과를 막는다. 성공 청크만 기준선을 전진시킨다.
    tiktokBatchSize: Math.max(1, Number(env.APIFY_TIKTOK_BATCH_SIZE || 50)),
    // 단일 플랫폼 일시 실패는 fail-soft. 연속 N회째부터만 핵심 실패로 승격하고 쿨다운 동안 재알림하지 않는다.
    platformFailureThreshold: Math.max(1, Number(env.PLATFORM_FAILURE_THRESHOLD || 3)),
    platformFailureAlertCooldownHours: Math.max(1, Number(env.PLATFORM_FAILURE_ALERT_COOLDOWN_HOURS || 12)),
    dryRun: String(env.DRY_RUN || 'true').toLowerCase() !== 'false',
    actors: {
      instagram: { id: required(env, 'APIFY_INSTAGRAM_ACTOR_ID'), input: json(env, 'APIFY_INSTAGRAM_INPUT_JSON') },
      youtube: { id: required(env, 'APIFY_YOUTUBE_ACTOR_ID'), input: json(env, 'APIFY_YOUTUBE_INPUT_JSON') },
      tiktok: { id: required(env, 'APIFY_TIKTOK_ACTOR_ID'), input: json(env, 'APIFY_TIKTOK_INPUT_JSON') },
      twitter: { id: required(env, 'APIFY_TWITTER_ACTOR_ID'), input: json(env, 'APIFY_TWITTER_INPUT_JSON') },
    },
  };
}
