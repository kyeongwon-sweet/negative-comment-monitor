// 공급자 독립 LLM 분류기. 기본 체인은 Gemini 무료 티어 → Anthropic → 키워드다.
// 어떤 공급자도 사용할 수 없거나 모두 실패하면 null을 반환하고 호출부가 키워드로 폴백한다.
import { readFileSync } from 'node:fs';
import { claimGeminiRequestBudget } from './gemini-budget.js';
import { OTHER_BRAND_MENTION_CATEGORY, isHumanReviewOnlyCategory } from './human-review-category.js';

// 내부 DB 라벨에서 뽑은 few-shot 예시(정상=[무시], 부정=숨김/차단). 주간 잡이
// src/classifier-exemplars.json을 갱신·커밋하면 여기서 읽어 프롬프트에 주입한다.
// 파일 내용은 classifier-hash.js가 해시에 포함하므로, 바뀔 때만 캐시가 무효화된다.
// ⚠️ 미탐 방지: 정상·부정이 모두 있을 때만 주입(스크립트가 불균형이면 빈 셋으로 둠).
let EXEMPLAR_BLOCK = '';
try {
  const raw = JSON.parse(readFileSync(new URL('./classifier-exemplars.json', import.meta.url), 'utf8'));
  const normal = Array.isArray(raw?.normal) ? raw.normal : [];
  const negative = Array.isArray(raw?.negative) ? raw.negative : [];
  if (normal.length && negative.length) {
    EXEMPLAR_BLOCK = '\n우리 서비스에서 사람이 실제로 판정한 예시입니다(참고용 — 위 규칙과 충돌하면 규칙이 우선, 애매할 때만 경향 참고):\n'
      + '[정상(부정 아님)으로 판정된 예시]\n'
      + normal.map((text) => `- ${String(text).slice(0, 80)}`).join('\n') + '\n'
      + '[부정(관리 대상)으로 판정된 예시]\n'
      + negative.map((text) => `- ${String(text).slice(0, 80)}`).join('\n') + '\n';
  }
} catch {
  EXEMPLAR_BLOCK = '';
}

const CHUNK = 25;
const TRANSIENT_HTTP_STATUSES = new Set([408, 409, 429, 500, 502, 503, 504, 529]);
const DEFAULT_GEMINI_MODEL = 'gemini-3.1-flash-lite';
const DEFAULT_ANTHROPIC_MODEL = 'claude-haiku-4-5-20251001';

let nextGeminiRequestAt = 0;

function wait(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function boundedAttempts(value, fallback = 4) {
  return Math.max(1, Math.min(5, Number(value || fallback)));
}

// 1순위 공급자만 기본 사용한다. 폴백은 llmFallbackProvider(LLM_FALLBACK_PROVIDER)로 명시할 때만.
// 2026-10-14 결정: Anthropic은 2026-08-25 크레딧 소진 후 미충전이라 폴백이 매번 'credit' 영구 오류로
// 실패만 했다(보류 결과는 동일, 오히려 즉시 경고 오탐 유발). 크레딧 충전 시 LLM_FALLBACK_PROVIDER=anthropic.
function providerOrder(config = {}) {
  const requested = String(config.llmProvider || (config.geminiKey ? 'gemini' : 'anthropic')).trim().toLowerCase();
  const primary = requested === 'anthropic' ? 'anthropic' : 'gemini';
  const fallback = String(config.llmFallbackProvider || '').trim().toLowerCase();
  return ['gemini', 'anthropic'].includes(fallback) && fallback !== primary ? [primary, fallback] : [primary];
}

function providerConfigured(provider, config = {}) {
  return provider === 'gemini' ? Boolean(config.geminiKey) : Boolean(config.anthropicKey);
}

export function configuredLlmProviders(config = {}) {
  return providerOrder(config).filter((provider) => providerConfigured(provider, config));
}

export function hasConfiguredLlmProvider(config = {}) {
  return configuredLlmProviders(config).length > 0;
}

function retryDelayMs(response, attempt, baseMs) {
  const retryAfter = Number(response?.headers?.get?.('retry-after'));
  if (Number.isFinite(retryAfter) && retryAfter > 0) return Math.min(30_000, retryAfter * 1000);
  const parsed = Number(baseMs);
  const base = Number.isFinite(parsed) ? Math.max(0, parsed) : 1_000;
  return Math.min(30_000, base * (2 ** attempt));
}

async function safeFailure(response, provider) {
  const status = Number(response?.status || 0);
  let payload = {};
  try { payload = await response.json(); } catch { payload = {}; }
  const type = String(payload?.error?.status || payload?.error?.type || payload?.type || '').toLowerCase();
  const message = String(payload?.error?.message || payload?.message || '').toLowerCase();
  let code = 'http';
  if (provider === 'anthropic' && /credit balance|billing|purchase credits/.test(message)) code = 'credit';
  else if (status === 401 || status === 403 || /auth|api key|permission|forbidden/.test(`${type} ${message}`)) code = 'auth';
  else if (provider === 'gemini' && status === 429
    && /per.?day|daily|requests[_ ]per[_ ]day|rpd|generate.*day/.test(message)) code = 'daily_quota';
  else if (status === 429 || /rate.limit|resource_exhausted|quota/.test(`${type} ${message}`)) code = 'rate_limit';
  else if (status >= 500) code = 'server';
  else if (status === 400) code = 'invalid_request';
  const kind = [400, 401, 403].includes(status) ? 'persistent'
    : TRANSIENT_HTTP_STATUSES.has(status) ? 'transient'
      : 'persistent';
  return { provider, status: status || 'http', code, kind };
}

function recordFailure(stats, failure) {
  if (!stats) return;
  stats.failedAttempts = (stats.failedAttempts || 0) + 1;
  // 내부 rolling 예산 거절은 공급자 장애가 아니다. 한 회차에 여러 번 나도(병렬 청크·승격 묶음) 전부 예산이면
  // '예상된 보류'로 본다(llm-health isExpectedBudgetDeferral). 12-16·12-17 공개 재감사가 예산 거절 3~6회로 degraded 오알림.
  if (failure.code === 'daily_budget') stats.budgetFailures = (stats.budgetFailures || 0) + 1;
  if (failure.code === 'server') stats.serverFailures = (stats.serverFailures || 0) + 1;
  if (failure.kind === 'persistent') stats.persistentFailures = (stats.persistentFailures || 0) + 1;
  else stats.transientFailures = (stats.transientFailures || 0) + 1;
  stats.providerFailures ||= {};
  stats.providerFailures[failure.provider] = (stats.providerFailures[failure.provider] || 0) + 1;
  stats.lastFailureProvider = failure.provider;
  stats.lastFailureStatus = failure.status;
  stats.lastFailureCode = failure.code;
  stats.lastFailureKind = failure.kind;
  // 공급자별 마지막 실패(코드·종류). 1순위가 일시 오류인데 폴백이 영구 오류(크레딧 소진 등)일 때
  // 원인 보고·경고 임계를 1순위 기준으로 판단하기 위해 남긴다(llm-health.summarizeLlmHealth).
  stats.providerLastFailure ||= {};
  stats.providerLastFailure[failure.provider] = { code: failure.code, kind: failure.kind };
}

function openPersistentCircuit(stats, provider) {
  if (!stats) return;
  stats.providerCircuit ||= {};
  stats.providerCircuit[provider] = true;
}

async function fetchWithRetry(provider, url, init, config, fetchImpl, stats) {
  const maxAttempts = boundedAttempts(
    provider === 'gemini' ? config?.geminiMaxAttempts : config?.anthropicMaxAttempts,
  );
  const baseMs = provider === 'gemini'
    ? Number(config?.geminiRetryBaseMs ?? 1_000)
    : Number(config?.anthropicRetryBaseMs ?? 1_000);
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    if (stats) {
      stats.attempts = (stats.attempts || 0) + 1;
      const key = `${provider}Attempts`;
      stats[key] = (stats[key] || 0) + 1;
    }
    try {
      if (provider === 'gemini') {
        const budget = await claimGeminiRequestBudget(config, fetchImpl);
        if (!budget.allowed) {
          recordFailure(stats, { provider, status: 'budget', code: 'daily_budget', kind: 'transient' });
          if (stats) {
            stats.geminiBudget ||= {};
            Object.assign(stats.geminiBudget, budget);
          }
          // 같은 프로세스의 나머지 청크·대상도 이미 같은 rolling budget에 걸리므로 즉시 회로를 연다.
          openPersistentCircuit(stats, provider);
          return null;
        }
      }
      // 12-21: 응답 없는 요청 하나가 회차 전체를 30분 제한까지 붙잡지 않게 요청마다 시간 상한을 둔다.
      const timeoutMs = Math.max(1_000, Number(config?.llmRequestTimeoutMs ?? 120_000));
      const response = await fetchImpl(url, init?.signal ? init : { ...init, signal: AbortSignal.timeout(timeoutMs) });
      if (response.ok) return response;
      const failure = await safeFailure(response, provider);
      recordFailure(stats, failure);
      if (failure.kind === 'persistent') openPersistentCircuit(stats, provider);
      // 분당 429는 백오프 재시도하지만, 일일 한도는 같은 회차에서 재시도해도 회복되지 않는다.
      if (failure.code === 'daily_quota') {
        openPersistentCircuit(stats, provider);
        return response;
      }
      if (!TRANSIENT_HTTP_STATUSES.has(Number(response.status)) || attempt + 1 >= maxAttempts) return response;
      await wait(retryDelayMs(response, attempt, baseMs));
    } catch (error) {
      recordFailure(stats, { provider, status: 'network', code: 'network', kind: 'transient' });
      throw error;
    }
  }
  return null;
}

async function waitForGeminiSlot(config) {
  const interval = Math.max(0, Number(config?.geminiRequestIntervalMs ?? 1_500));
  const remaining = nextGeminiRequestAt - Date.now();
  if (remaining > 0) await wait(remaining);
  nextGeminiRequestAt = Date.now() + interval;
}

const OWNED_CHANNEL_POLICY =
  "\n소유 YouTube 채널 확대 정책(댓글 앞에 [소유채널] 표시가 있는 경우에만 적용):\n" +
  "- 제품 불만뿐 아니라 라라스윗 브랜드·회사·마케팅을 향한 적대·혐오도 부정입니다(예: '라라스윗 왤케 비호감').\n" +
  "- 허위광고·조작·사실 왜곡 지적(예: '허위로 만들어 이미지 망침', '언급한 적 없다'), 법적 위협·저격(예: '소속사한테 고소'), 브랜드나 캠페인을 깎아내리는 냉소·조롱(예: '존나 설레는 댓글창 열기', '두쫀쿠가 더 팔리겠다')도 부정입니다.\n" +
  "- 원재료·성분·유지방 등을 근거로 경쟁 제품(예: 하겐다즈)과 비교하며 품질을 깎아내리는 것도 부정입니다(예: '원재료 보소 하겐다즈랑 어딜 비교하노', '원재료 봐라 비교대상이 아니다', '유지방 5%면 프리미엄 대비 매우 낮은 편').\n" +
  "- 댓글·여론 조작 의혹 제기도 부정입니다(예: '댓글알바 작작 써라', '댓글알바 수준', '앵무새라 믿고 거른다', '근거도 없이 엘리트가 만들었다며').\n" +
  "- 영상 내용·주장을 통째로 부정·조롱하는 관용표현도 부정입니다(예: '뭔 헛소리야', '개쌉소리', '가지가지 하네', '족구하고 있네', '지랄이 풍년이네', '듣보 아이스크림').\n" +
  "- 이 지면은 브랜드가 올린 영상·광고이므로, 특정 댓글러나 광고 모델 개인을 지목하지 않은 채 남긴 적대·거부·조롱 한두 마디는 이 영상·광고·브랜드를 향한 것으로 보고 부정입니다(예: '차단', '꺼져', 'ㄲㅈ', '노잼', '극혐', '수준 보소', '뭔 건물을 사 아직 그 정도는 아니여').\n" +
  "- 광고 그 자체에 대한 피로·거부·냉소도 부정입니다(예: '또 광고냐', '광고 지겹다', '이 채널 광고채널이네', '왜 자꾸 뜨나 했더니 광고', '광고라서 거른다').\n" +
  "- 영상의 핵심 설정(예: 품절·희소성)을 실제 매장 상황과 다르다며 '컨셉/연출'로 의심하면 광고 진정성을 깎아내리는 부정입니다(예: '컨셉이네, 가는 GS마다 있음', '왜 품절이라는 거야? 갈 때마다 있던데').\n" +
  "- 이 광고 제품 대신 직접 경쟁품을 강하게 선호·찬양하는 댓글도 경쟁품 비교 부정입니다(예: '초딩인데 메로나가 존맛입니다'). 단 두 제품을 함께 좋아한다는 표현은 정상입니다.\n" +
  "- 광고 모델·인플루언서 개인의 외모·호감을 긍정적으로 표현하면 정상입니다(예: '○○님 잘생겼다'). 단 연기·연출에 대한 비판·조롱('발연기', '연출 오글거려' 등)은 부정입니다. 단순 '광고네' 인지나 '광고 참신하다/잘 만들었다' 같은 칭찬은 정상입니다.\n" +
  // 2026-10-28 운영 판정(사람이 직접 숨김 결정한 소유채널 미탐 14건). 아래 부정·정상 경계는 사람 기준이다.
  "- 영상이 유행·인기·대세라고 소개하는 제품·인물의 인지도를 부정하거나 깎아내리면 부정입니다(예: '한번도 못봤는데', '이런게 있는지도 몰랐는데', '이런거 특: 나만 모름', '그래서 이거 누가 먹음?', '내 인생 처음보는 유튜버인데', '첨봄 진짜', '누군데 그래서', '순위가 왜 저모냥이지'). 단 '처음 보는데 맛있어 보여요'처럼 호기심·호감·구매의향이 붙으면 정상입니다.\n" +
  "- 광고인 줄 몰랐다며 되묻는 반응(예: '이거 광고였어??')은 뒷광고·기만을 의심하는 부정입니다. 단 '라라스윗 광고네 여기도'처럼 광고임을 담담히 알아보기만 하는 말은 정상입니다. 광고 재탕·복붙 냉소(예: '복붙해서 나오것네'), 철 지난 얘기라는 깎아내림(예: '언제쩍이냐')은 부정입니다.\n" +
  "- 영상 속 장면·주장(판매처·출시 순서·가격 등)을 사실이 아니라고 반박하면 부정입니다(예: '애초에 세븐에 안팔지않냐… 처음에 나온건뭐냐', '요즘은 3000원이던데').\n" +
  "- 부모를 들먹이는 패드립은 누구를 향하든 부정입니다(예: '부모님이 없다는데요?').\n" +
  "- '이게 뭔데', '그게 뭔데', '고1인데 이게 뭔데', '그래서 바치케가 뭔데요;;;'처럼 모른다며 시큰둥하게 되묻는 말도 유행·인지도를 깎는 부정입니다(2026-10-30 사람 판정). 구매처·가격·정보를 구체적으로 묻는 질문('어디서 팔아요?')은 정상입니다.\n" +
  "- 반면 먹방 장르 자체에 대한 개인 의견(예: '먹방 왜 보는지 모르겠다'), '밥은 먹고 사냐' 같은 가벼운 농담, '편의점에 쌓여있던데' 같은 단순 재고 관찰은 정상입니다.\n" +
  "- 단순 질문·사실 확인·가격/구매처 문의·재고 언급·제품과 무관한 농담은 기존처럼 정상입니다. 단, 위처럼 광고의 품절·희소성 설정이 거짓 컨셉이라고 의심하거나 영상 속 가격·판매처를 반박하는 언급은 부정입니다.\n" +
  "- [소유채널] 표시가 없는 일반 협찬·제3자 채널에는 이 확대 정책을 절대 적용하지 마세요.\n";

const AWARENESS_AD_POLICY =
  "\n유료 인지광고 정책([인지광고] 표시가 있는 댓글에만 적용):\n" +
  "- 이 지면은 라라스윗이 돈을 낸 광고입니다. 위 '정상' 예외보다 이 정책이 우선합니다.\n" +
  "- 제품·브랜드와 무관한 타 인물·연예인·지인 언급·비교·드립으로 광고 흐름을 흐리면 부정 (예: '△△ 닮았다', '잠뜰은 박슬기').\n" +
  "- 특정 댓글러나 모델을 지목하지 않은 채 남긴 문맥 없는 적대·거부·조롱 한두 마디도 부정 (예: '차단', '꺼져', 'ㄲㅈ', '노잼', '극혐').\n" +
  "- 광고 모델·연출·연기에 대한 비판·조롱은 부정 (예: '발연기', '연출 오글거려'). 단 모델 개인의 외모·호감 칭찬('○○님 잘생겼다')은 정상.\n" +
  "- 댓글러 간 다툼·시비·신고 유도는 부정 (예: '너나 잘하세요', '신고함').\n" +
  // 12-21 사용자 결정: 다른 브랜드 이름만 나오는 광고 댓글은 봇이 정하지 않고 사람이 보고 정한다(숨기지 않고 카드만).
  "- 다른 브랜드·다른 회사 제품의 이름이 나오지만 라라스윗과 광고 제품을 깎아내리지 않는 댓글(이름만 언급, 취향, 밈, 가격·재고 비교 등)은 숨길지 담당자가 직접 정합니다. alert=true, category는 '" + OTHER_BRAND_MENTION_CATEGORY + "'으로 표시하세요 (예: '올 때 메로나', '메로나도 맛있죠', '저는 설레임 먹을게요', '난 빠삐코가 제일 좋아').\n" +
  "- 다른 브랜드·제품을 들어 라라스윗이나 광고 제품을 깎아내리면 '" + OTHER_BRAND_MENTION_CATEGORY + "'이 아니라 '경쟁품 비교' 부정입니다 (예: '이거 살 바엔 새우깡 먹지', '포스틱이 훨씬 나음', '메로나 하위호환').\n" +
  "- 편의점·마트·다이소 같은 판매처 이름, 라라스윗의 다른 제품, 우리 제품을 칭찬하려고 다른 브랜드와 견주는 말(예: '메로나보다 맛있어요')은 '" + OTHER_BRAND_MENTION_CATEGORY + "'이 아닙니다.\n" +
  "- 단순 질문·사실 확인·가격/구매처·재고 언급, 팬의 호감·구매의향은 광고에서도 정상.\n";

const PROMPT_HEAD =
  "당신은 '라라스윗'(저당 아이스크림·디저트 브랜드, 대표 제품 '쫀득바') 협찬 게시물의 댓글 검토 담당입니다.\n" +
  "아래 댓글 중 **제품·음식·브랜드를 직접 겨냥한 부정적 언급**만 골라내세요(관리·삭제 대상). 확신이 서지 않으면 정상으로 두세요.\n\n" +
  "부정으로 판단(alert=true):\n" +
  "- 맛·식감·품질·양·가격에 대한 명확한 불만·혹평 (예: '맛없어', '별로', '돈아깝', '과일 저건 좀 에바')\n" +
  "- 구매 만류 (예: '사지 마세요')\n" +
  "- 허위·과대광고 지적, 성분·진위를 정면으로 부정 (예: '허위광고하지마라', '성분표에 멜론이 없던데요?')\n" +
  "- 경쟁 제품을 들어 **라라스윗/쫀득바를 명확히 깎아내리거나 제품의 차별성·우위를 비꼼** (예: '이거 살 바엔 메로나 먹지', '뭔 메로나를 제쳐', '쫀득바보다 메론바가 낫다')\n" +
  "- **광고/바이럴/협찬 자체에 대한 냉소·의심·목적 비꼼, 광고 노출 피로·거부** (예: '또 광고냐', '광고 지겹다', '저거 몇번이나 보는거여', '슈기 홍보임 아스크림 홍보임 ㅋㅋ', '맨날 광고에서만 봤지', '이 채널 광고채널이네')\n" +
  "- **제품·브랜드·회사를 겨냥한** 욕설·비속어·적대·혐오 (예: '이 회사 씨발', '라라스윗 극혐', '라라스윗 왤케 비호감')\n" +
  "- 정치적 비하·조롱·드립 (예: '2찍', 정치인 이름을 건 조롱)\n" +
  "정상으로 판단(alert=false):\n" +
  "- 긍정·중립·감탄·질문·태그·이모지, 제품·브랜드에 대한 호감·구매의향, 이 게시물의 인플루언서·모델에 대한 응원·칭찬.\n" +
  "- **'광고'라는 단어가 있어도 팬이 호감·기대·구매의향을 표현하면 정상.** 예: '후님이 광고하니까 꼭 먹어볼게요🥰 잘생겼어용', '헐 후님이 광고를 하시다니!!', '터후님 광고 너무 잘찍으세요 아자스'.\n" +
  "- **타 인물·연예인·지인 언급, 닮은꼴·비교, 사적인 잡담·드립은 정상** (예: '△△ 닮았다', '재력보소 이재용 저리가라', '우리 이모가 좋아함'). 제품·브랜드를 깎아내리지 않으면 부정 아님. (단 정치적 비하·조롱은 위 부정 항목대로 부정.)\n" +
  "- **댓글러끼리의 캐주얼한 욕설·강조어·티키타카는 정상** (예: '개웃기네', '존나 놀라움', 'ㅈㄴ 웃김', '개처먹엇어요'). 욕설·강조어가 제품·브랜드·회사를 겨냥하지 않았으면 부정 아님.\n" +
  "- 댓글러 간 가벼운 시비·농담·신고 드립도 제품·브랜드 비방이 아니면 정상 (예: '왜이렇게 화가 났어요ㅋㅋ', '너나 잘하세요').\n" +
  "- **경쟁 제품을 단순 언급·사실 정정·취향 표현만** 하고 라라스윗/쫀득바를 깎아내리지 않으면 정상 (예: '메로나도 맛있죠', '걍 메로나임', '메론바가 원조지'). 경쟁품 이름이 있다고 부정 아님.\n" +
  "- 모호한 아쉬움·잡담, 외국어로 된 잡담은 명확한 제품·브랜드 비방이 아니면 정상 (예: '뭔가 좀 부족한 느낌', '양 줄었나?').\n" +
  "- 다른 매장·다른 제품·재고 등 **제품/브랜드를 직접 깎아내리지 않는 가용성·사실 관찰은 정상.** 예: '지금 베라 갈려고 했는데 이게 왜 나오는데', 'gs네 cu면 갈만했는데 까비'.\n" +
  "- '광고', '바이럴', '별로', 경쟁제품명이 있어도 문장 전체가 긍정이거나 다른 대상을 부정하고 라라스윗 제품은 칭찬하면 정상.\n\n";

const PROMPT_CATEGORIES = '제품 불만|광고/바이럴 의심|성분/진위 의혹|경쟁품 비교|판매방식 불만|욕설/비속어|브랜드 적대/조롱';

// '타 브랜드 언급'은 인지광고 댓글에만 쓰는 사람 판단 분류다. 광고가 아닌 묶음의 지시문은 예전 그대로 둔다.
function promptTail(hasAwarenessContext) {
  const categories = hasAwarenessContext
    ? `${PROMPT_CATEGORIES}|${OTHER_BRAND_MENTION_CATEGORY}|정상`
    : `${PROMPT_CATEGORIES}|정상`;
  return '\n\nJSON 배열로만 답하세요: [{"i":번호,"alert":true|false,'
    + `"category":"${categories}",`
    + '"reason":"한줄 근거, 한자 쓰지 말고 순우리말로(예: 貶下→깎아내림, 是非→시비) (정상이면 빈 문자열)"}]';
}

const RESULT_SCHEMA = {
  type: 'array',
  items: {
    type: 'object',
    properties: {
      i: { type: 'integer' },
      alert: { type: 'boolean' },
      category: { type: 'string' },
      reason: { type: 'string' },
    },
    required: ['i', 'alert', 'category', 'reason'],
    additionalProperties: false,
  },
};

function buildPrompt(chunk) {
  // 유튜브 광고는 소유채널에 올린 영상이라 두 플래그를 모두 가진다. 예전엔 [인지광고]만 붙여 소유채널 정책이
  // 빠졌다(10-29 ZHJhbOaaWzE '두근두근 설레는댓글창 열기'가 광고 경로에서 정상 → 같은 지문 캐시로 소유 경로도 정상).
  // 이제 두 마커·두 정책을 함께 붙인다.
  const hasAwarenessContext = chunk.some((comment) => comment?.awarenessAdScope === true);
  const hasOwnedChannelContext = chunk.some((comment) => comment?.ownedChannelBrandHostilityScope === true);
  const numbered = chunk.map((comment, index) => {
    const scope = (comment?.awarenessAdScope === true ? '[인지광고]' : '')
      + (comment?.ownedChannelBrandHostilityScope === true ? '[소유채널]' : '');
    return `${index}. ${scope ? `${scope} ` : ''}${String(comment?.text || '').slice(0, 300)}`;
  }).join('\n');
  return PROMPT_HEAD
    + (hasOwnedChannelContext ? OWNED_CHANNEL_POLICY : '')
    + (hasAwarenessContext ? AWARENESS_AD_POLICY : '')
    + EXEMPLAR_BLOCK
    + '\n댓글 목록:\n' + numbered + promptTail(hasAwarenessContext);
}

function parseResults(text, chunkLength) {
  const match = String(text || '').match(/\[[\s\S]*\]/);
  const array = match ? JSON.parse(match[0]) : [];
  const byIndex = new Map();
  for (const row of array) if (row && Number.isInteger(row.i)) byIndex.set(row.i, row);
  const out = [];
  for (let index = 0; index < chunkLength; index += 1) {
    const row = byIndex.get(index);
    // 누락/불완전 응답을 정상(false)으로 대리판정하면 캐시·seen이 오염된다. 호출부가 해당 슬롯을
    // llm_deferred로 보류하도록 null을 유지한다.
    if (!row || typeof row.alert !== 'boolean') { out.push(null); continue; }
    // '타 브랜드 언급'은 사람에게 보여 줄 카드다. 모델이 alert=false로 답해도 분류를 따른다(숨기진 않는다).
    // 광고가 아닌 지면이면 hybrid-classify가 다시 정상으로 되돌린다.
    const alert = row.alert === true || isHumanReviewOnlyCategory(row.category);
    const category = alert ? String(row.category || '부정언급') : '정상댓글';
    out.push({
      alert,
      category,
      reason: alert ? String(row.reason || category).slice(0, 200) : '',
      priority: category === '욕설/비속어' ? 'high' : 'normal',
    });
  }
  return out;
}

function recordSuccess(stats, provider, chunkLength, usage = {}) {
  if (!stats) return;
  const input = Number(usage.input || 0);
  const output = Number(usage.output || 0);
  const cacheRead = Number(usage.cacheRead || 0);
  const cacheCreate = Number(usage.cacheCreate || 0);
  stats.calls = (stats.calls || 0) + 1;
  stats.reviewed = (stats.reviewed || 0) + chunkLength;
  stats.inputTokens = (stats.inputTokens || 0) + input;
  stats.outputTokens = (stats.outputTokens || 0) + output;
  stats.cacheRead = (stats.cacheRead || 0) + cacheRead;
  stats.cacheCreate = (stats.cacheCreate || 0) + cacheCreate;
  const prefix = provider === 'gemini' ? 'gemini' : 'anthropic';
  stats[`${prefix}Calls`] = (stats[`${prefix}Calls`] || 0) + 1;
  stats[`${prefix}InputTokens`] = (stats[`${prefix}InputTokens`] || 0) + input;
  stats[`${prefix}OutputTokens`] = (stats[`${prefix}OutputTokens`] || 0) + output;
  if (provider === 'anthropic') {
    stats.anthropicCacheRead = (stats.anthropicCacheRead || 0) + cacheRead;
    stats.anthropicCacheCreate = (stats.anthropicCacheCreate || 0) + cacheCreate;
  }
  stats.lastSuccessfulProvider = provider;
}

async function classifyWithAnthropic(prompt, chunkLength, config, fetchImpl, stats) {
  const response = await fetchWithRetry('anthropic', 'https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: {
      'x-api-key': config.anthropicKey,
      'anthropic-version': '2023-06-01',
      'content-type': 'application/json',
    },
    body: JSON.stringify({
      model: config.anthropicModel || DEFAULT_ANTHROPIC_MODEL,
      max_tokens: 2000,
      messages: [{ role: 'user', content: prompt }],
    }),
  }, config, fetchImpl, stats);
  if (!response?.ok) return null;
  const data = await response.json();
  const usage = data.usage || {};
  const result = parseResults((data.content || []).map((block) => block.text || '').join(''), chunkLength);
  recordSuccess(stats, 'anthropic', chunkLength, {
    input: usage.input_tokens,
    output: usage.output_tokens,
    cacheRead: usage.cache_read_input_tokens,
    cacheCreate: usage.cache_creation_input_tokens,
  });
  return result;
}

async function classifyWithGemini(prompt, chunkLength, config, fetchImpl, stats) {
  await waitForGeminiSlot(config);
  const model = config.geminiModel || DEFAULT_GEMINI_MODEL;
  const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`;
  const response = await fetchWithRetry('gemini', endpoint, {
    method: 'POST',
    headers: { 'x-goog-api-key': config.geminiKey, 'content-type': 'application/json' },
    body: JSON.stringify({
      contents: [{ role: 'user', parts: [{ text: prompt }] }],
      generationConfig: {
        responseMimeType: 'application/json',
        responseJsonSchema: RESULT_SCHEMA,
        maxOutputTokens: 2000,
        temperature: 0,
      },
    }),
  }, config, fetchImpl, stats);
  if (!response?.ok) return null;
  const data = await response.json();
  const usage = data.usageMetadata || {};
  const text = (data.candidates || [])
    .flatMap((candidate) => candidate?.content?.parts || [])
    .map((part) => part?.text || '')
    .join('');
  const result = parseResults(text, chunkLength);
  recordSuccess(stats, 'gemini', chunkLength, {
    input: usage.promptTokenCount,
    output: usage.candidatesTokenCount,
    cacheRead: usage.cachedContentTokenCount,
  });
  return result;
}

async function classifyChunk(prompt, chunkLength, config, fetchImpl, stats) {
  const providers = configuredLlmProviders(config);
  for (const provider of providers) {
    if (stats?.providerCircuit?.[provider]) continue;
    try {
      const result = provider === 'gemini'
        ? await classifyWithGemini(prompt, chunkLength, config, fetchImpl, stats)
        : await classifyWithAnthropic(prompt, chunkLength, config, fetchImpl, stats);
      if (result) return result;
    } catch {
      // 공급자 실패는 다음 공급자로 격리한다. 원문·키·응답 본문은 로그에 남기지 않는다.
    }
  }
  if (stats) {
    const remaining = providers.filter((provider) => !stats?.providerCircuit?.[provider]);
    stats.llmCircuitOpen = providers.length > 0 && remaining.length === 0;
  }
  return null;
}

// comments: [{text}], 반환: [{alert, category, reason, priority}] 또는 null(키워드 폴백).
// stats에는 댓글 내용/키 없이 공급자별 호출·토큰·실패 집계만 누적한다.
export async function classifyCommentsLLM(comments, config, fetchImpl = fetch, stats = null) {
  if (!hasConfiguredLlmProvider(config) || !comments.length) return null;
  const out = [];
  for (let index = 0; index < comments.length; index += CHUNK) {
    const chunk = comments.slice(index, index + CHUNK);
    const result = await classifyChunk(buildPrompt(chunk), chunk.length, config, fetchImpl, stats);
    if (!result) return null;
    out.push(...result);
  }
  return out;
}
