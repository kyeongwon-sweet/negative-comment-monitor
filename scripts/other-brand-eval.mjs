// 광고 댓글 '타 브랜드 언급' 분리 평가(12-21 사용자 결정: 다른 브랜드 이름만 나오면 사람이 보고 정한다).
// 최근 N일 광고 알림 중 '경쟁품 비교'·'타 브랜드 언급'이었던 실제 댓글을 운영 분류 경로
// (약한 모델 → 광고 지면 강한 모델 2차 → 하드넷)에 다시 통과시켜 hide(봇 자동 숨김)·review(사람 판단)·keep(정상)을 센다.
// 공개 레포라 로그에는 알림 id·출처·판정·분류만 남기고 댓글 본문은 찍지 않는다. 읽기 전용: DB에 쓰지 않는다.
// Supabase를 분류 설정에 넘기지 않는다: 운영 분류 캐시(이월 포함)가 끼면 새 프롬프트가 아니라 옛 판정을 재게 된다.
import { classifyCommentsHybrid } from '../src/hybrid-classify.js';
import { isHumanReviewOnlyCategory } from '../src/human-review-category.js';
import { evalConfig } from './owned-policy-eval.mjs';

const BASE_TARGET = { brandName: '라라스윗', channelCategory: '인지 광고', awarenessAdScope: true };

// 운영과 같은 스코프 플래그: 유튜브 광고는 소유채널에 올린 영상이라 소유 정책도 함께 받는다.
export const AD_TARGETS = Object.freeze({
  youtube_ads: { ...BASE_TARGET, platform: 'youtube', source: 'youtube_ads', ownedChannelBrandHostilityScope: true,
    url: 'https://www.youtube.com/watch?v=other-brand-eval', postKey: 'yt:other-brand-eval' },
  meta_ads: { ...BASE_TARGET, platform: 'instagram', source: 'meta_ads',
    url: 'https://www.instagram.com/p/other-brand-eval/', postKey: 'ig:other-brand-eval' },
  tiktok_ads: { ...BASE_TARGET, platform: 'tiktok', source: 'tiktok_ads',
    url: 'https://www.tiktok.com/@other-brand-eval/video/1', postKey: 'tt:other-brand-eval' },
});

// 새 기준에서도 정상이어야 하는 지어낸 문장(실제 댓글 아님): 판매처·우리 제품·칭찬하려는 비교·구매 문의.
export const CONTROL_CASES = Object.freeze([
  { id: 'control-store-stock', text: '편의점에 엄청 쌓여있던데요' },
  { id: 'control-store-question', text: 'gs25에도 팔아요?' },
  { id: 'control-store-seen', text: '다이소에서 봤어요' },
  { id: 'control-praise-compare', text: '메로나보다 훨씬 맛있어요!' },
  { id: 'control-own-product', text: '쫀득바 다음엔 크봉도 먹어볼게요' },
  { id: 'control-question', text: '이거 칼로리 얼마예요?' },
  { id: 'control-intent', text: '맛있겠다 내일 사먹어야지' },
]);

export function verdict(result) {
  if (!result) return 'none';
  if (result.alert === true && (result.humanReviewOnly === true || isHumanReviewOnlyCategory(result.category))) return 'review';
  return result.alert === true ? 'hide' : 'keep';
}

export async function loadAdOtherBrandAlerts(env, { days = 60, now = Date.now() } = {}, fetchImpl = fetch) {
  const base = String(env.SUPABASE_URL || '').replace(/\/$/, '');
  const key = String(env.SUPABASE_SERVICE_ROLE_KEY || '');
  if (!base || !key) throw new Error('SUPABASE_URL/SUPABASE_SERVICE_ROLE_KEY 없음');
  const since = new Date(now - days * 24 * 60 * 60 * 1000).toISOString();
  const rows = [];
  for (let offset = 0; ; offset += 1000) {
    const url = new URL(`${base}/rest/v1/negative_comment_alerts`);
    url.searchParams.set('select', 'id,source,comment_text');
    url.searchParams.set('source', 'in.(youtube_ads,meta_ads,tiktok_ads)');
    url.searchParams.set('category', 'in.("경쟁품 비교","타 브랜드 언급")');
    url.searchParams.set('alerted_at', `gte.${since}`);
    url.searchParams.set('order', 'id.asc');
    url.searchParams.set('offset', String(offset));
    url.searchParams.set('limit', '1000');
    const res = await fetchImpl(url, { headers: { apikey: key, Authorization: `Bearer ${key}` } });
    if (!res.ok) throw new Error(`광고 알림 조회 실패 (${res.status})`);
    const page = await res.json();
    rows.push(...page);
    if (page.length < 1000) break;
  }
  return rows.filter((row) => AD_TARGETS[row.source] && String(row.comment_text || '').trim());
}

// cases: [{ id, source, text, control? }]. 출처별로 운영 타겟을 붙여 한 번에 판정한다.
export async function runOtherBrandEval(cases, config, classifier) {
  const rows = [];
  for (const [source, target] of Object.entries(AD_TARGETS)) {
    const group = cases.filter((item) => item.source === source);
    if (!group.length) continue;
    const stats = {};
    const risks = await classifyCommentsHybrid(group.map((item) => ({ text: item.text })), target, config, classifier, stats);
    group.forEach((item, index) => {
      rows.push({
        id: item.id,
        source,
        control: item.control === true,
        got: verdict(risks[index]),
        category: risks[index]?.category || '',
        engine: risks[index]?.engine || '',
      });
    });
  }
  const controlFlags = rows.filter((row) => row.control && row.got !== 'keep');
  return { rows, controlFlags };
}

function countBy(rows, keyOf) {
  const counts = {};
  for (const row of rows) counts[keyOf(row)] = (counts[keyOf(row)] || 0) + 1;
  return counts;
}

async function main() {
  const config = evalConfig();
  if (!config.geminiKey) {
    console.error('[other-brand-eval] GEMINI_API_KEY 없음');
    process.exit(2);
  }
  const days = Math.max(1, Math.min(180, Number(process.env.OTHER_BRAND_EVAL_DAYS || 60) || 60));
  const alerts = await loadAdOtherBrandAlerts(process.env, { days });
  const cases = [
    ...alerts.map((row) => ({ id: String(row.id), source: row.source, text: String(row.comment_text) })),
    ...['youtube_ads', 'meta_ads'].flatMap((source) => CONTROL_CASES.map((item) => ({ ...item, id: `${item.id}@${source}`, source, control: true }))),
  ];
  const { rows, controlFlags } = await runOtherBrandEval(cases, config);
  console.log(`[other-brand-eval] weak=${config.geminiModel} strong=${config.ownedBrandEscalationModel} days=${days} alerts=${alerts.length} controls=${cases.length - alerts.length}`);
  for (const row of rows) {
    console.log(`${row.got.padEnd(6)} ${row.id} source=${row.source} category=${row.category} engine=${row.engine}`);
  }
  const real = rows.filter((row) => !row.control);
  console.log(`[other-brand-eval] verdicts=${JSON.stringify(countBy(real, (row) => row.got))} bySource=${JSON.stringify(countBy(real, (row) => `${row.source}:${row.got}`))}`);
  console.log(`[other-brand-eval] categories=${JSON.stringify(countBy(real, (row) => row.category || '(none)'))}`);
  console.log(`[other-brand-eval] controlFlags=${controlFlags.length} ${controlFlags.map((row) => `${row.id}:${row.got}`).join(' ')}`);
  if (controlFlags.length) process.exit(1);
}

if (process.argv[1] && import.meta.url === `file://${process.argv[1].replace(/\\/g, '/')}`) {
  await main();
}
