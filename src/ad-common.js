import { kstDateKey } from './schedule.js';
import { isKbongText, KBONG_PRODUCT_CODE } from './kbong.js';

// 광고 어댑터(메타·틱톡·유튜브) 공통 유틸. 각 어댑터는 자기 이름의 얇은 wrapper로 노출하고
// 로직은 여기 단일 소스로 둔다(중복 제거 — 창 판정·원장키·실행여부를 한 곳에서 유지).

// 인지 광고는 어댑터 config의 고정 상품(JD)보다 실제 캠페인 정체성이 우선한다.
// Meta는 campaign_name이 없을 수 있어 소재명(adTitle)을 보조 신호로 사용한다.
// JD복·JD그사(쫀득바 상품)는 캠페인명에 파인트·제과 단어가 섞여도 다른 상품군으로 오분류하지 않는다(상품 분류 보호. 담당자 최우선 규칙은 2026-10-22 제거).
// JD그사 = 리얼 그릭사과 쫀득바(2026-11 출시, 사용자 지시 "JD그사도 쫀득바로 분류").
export function awarenessProductName(defaultProductName, campaignName = '', adTitle = '') {
  const fallback = String(defaultProductName || '').trim();
  const identity = `${String(campaignName || '')} ${String(adTitle || '')}`;
  // 크봉 단어가 있으면 무조건 크봉(11-25 사용자 지정) — 다른 상품 규칙보다 먼저.
  if (isKbongText(identity)) return KBONG_PRODUCT_CODE;
  if (/JD(?:복|그사)/i.test(`${fallback} ${identity}`)) return fallback;
  if (/블트하|제과|맛피아|감자스틱/i.test(identity)) return 'JG';
  // 파인트 캠페인은 '파인트' 대신 상품 코드 'P팝'만 적히기도 한다(10-30 사용자 확인). 'P바치'(바치케)는 별개.
  if (/파인트|(?:^|[^A-Za-z0-9가-힣])P팝/i.test(identity)) return 'P';
  // 딸기연유 쫀득바(JD딸연, 12-18 담당 김바다 지정) — 상품명을 'JD'로 접지 않고 남겨 담당 규칙이 알아보게 한다.
  if (/jd/i.test(fallback) && /딸연|딸기\s*연유/i.test(identity)) return 'JD딸연';
  return fallback;
}

// KST 아침 배치 창 판정. prefix = 'META_ADS' | 'TIKTOK_ADS' | 'YOUTUBE_ADS'.
// {prefix}_FORCE=true면 시간 무관 실행(수동), 아니면 KST {prefix}_WINDOW_START(8)~END(11)시.
export function inAdMorningWindow(now = Date.now(), env = process.env, prefix) {
  if (String(env[`${prefix}_FORCE`] || '').toLowerCase() === 'true') return true;
  const start = Number(env[`${prefix}_WINDOW_START`] || 8);
  const end = Number(env[`${prefix}_WINDOW_END`] || 11);
  const kstHour = new Date(now + 9 * 3600 * 1000).getUTCHours();
  return kstHour >= start && kstHour <= end;
}

// 일일 실행 원장 키. scope = 'tiktok-ads' | 'youtube-ads', id = advertiser/customer id.
export function dailyAdRunKey(scope, id, now = Date.now()) {
  return `daily:${scope}:${id}:${kstDateKey(now)}`;
}

// 문맥판정 보류가 있으면 일일 성공키를 쓰지 않는다. 비용 원장은 실행별 키로 남고,
// hasAdRunToday는 false를 유지하므로 같은 아침 창의 다음 웨이크가 자동 재분류한다.
export function adClassificationLedgerKey(scope, dailyKey, stats = {}, now = Date.now(), env = process.env) {
  if (Number(stats.llmDeferredComments || 0) <= 0) return dailyKey;
  return `${scope}-deferred:${env.GITHUB_RUN_ID || now}:${env.GITHUB_RUN_ATTEMPT || '1'}`;
}

// 오늘 이미 성공 실행했는지: cost_usage_ledger에 runKey 존재 여부.
// ⚠️ 조회 실패는 false(fail-open) — 원장 장애로 감시가 안 도는 것보다 재실행이 낫다.
export async function hasAdRunToday(config, runKey, fetchImpl = fetch) {
  if (!config.supabaseUrl || !config.supabaseKey) return false;
  try {
    const response = await fetchImpl(
      `${config.supabaseUrl}/rest/v1/cost_usage_ledger?select=run_key&run_key=eq.${encodeURIComponent(runKey)}&limit=1`,
      { headers: { apikey: config.supabaseKey, Authorization: `Bearer ${config.supabaseKey}` } },
    );
    if (!response.ok) return false;
    const rows = await response.json();
    return Array.isArray(rows) && rows.length > 0;
  } catch {
    return false;
  }
}
