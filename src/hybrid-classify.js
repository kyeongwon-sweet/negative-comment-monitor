import { classifyNegativeComment, findEntityContext, matchesOwnedHardHostility, needsContextualReview } from './classify.js';
import { classifyCommentsLLM, hasConfiguredLlmProvider } from './llm.js';
import { commentFingerprint } from './dedup.js';
import {
  cacheEnabled,
  classificationCacheFingerprint,
  computeClassifierHash,
  lookupCache,
  storeCache,
} from './cache.js';
import { loadFalsePositives } from './review.js';
import { isAdCommentSource } from './routing.js';
import { OTHER_BRAND_MENTION_CATEGORY, isHumanReviewOnlyCategory } from './human-review-category.js';
import { isHighConfidenceOwnerRisk } from './youtube-owner-risk.js';

// 12-22 사용자 결정: 욕이 섞인 광고 댓글은 다른 브랜드 이름이 나와도 사람 판단 카드로 넘기지 않고
// 예전처럼 봇이 숨긴다. 여기서 '바로 숨김'을 정하므로 뜻이 갈리지 않는 욕만 쓴다
// (keywords.js의 PROFANITY_KEYWORDS는 LLM 문맥 판정으로 보내는 넓은 목록이라 그대로 쓰지 않는다).
// - 띄어쓰기를 지우지 않는다: '수박바 씨 발라 먹는 맛', '출시 발표'가 욕으로 붙지 않게.
// - '출시발표·시발점', '닥쳐오다'는 뺀다. 'ㅈㄹ'('ㅇㅈㄹㅇ'), '새끼'(새끼손가락), '꺼져'(불 꺼져),
//   '개새'(개새우깡), '엿먹'(엿 먹기), '개같'처럼 뜻이 갈리는 말은 넣지 않는다. 이런 댓글은 지금처럼 사람 카드로 간다.
const AD_CLEAR_PROFANITY = /ㅅㅂ|ㅆㅂ|ㅂㅅ|ㅅㄲ|씨발|씨팔|(?<!출)시발(?!점)|병신|지랄|좆|ㅈ같|미친놈|미친년|개새끼|닥쳐(?![오온왔올])/;

export function hasClearProfanity(text) {
  return AD_CLEAR_PROFANITY.test(String(text || '').normalize('NFC'));
}

// 사람이 오탐(false_positive)으로 표시한 지문의 강제 정상 결과(분류기 해시와 무관하게 최우선).
function humanFalsePositiveResult() {
  return { alert: false, category: '정상댓글', priority: 'none', entity: { matched: true }, engine: 'human-fp', reason: '사람 오탐 판정(false_positive)' };
}

// 강한 모델 2차 판정 호출 단위(llm.js CHUNK와 같게). 실패가 이 단위 안에 갇힌다.
const ESCALATION_GROUP_SIZE = 25;

function llmDeferredResult(previous = {}) {
  return {
    ...previous,
    alert: false,
    deferred: true,
    category: 'llm_deferred',
    priority: 'none',
    engine: 'llm-deferred',
    reason: 'LLM 문맥 판정 보류',
  };
}

export function isLlmDeferred(result) {
  return result?.deferred === true || result?.category === 'llm_deferred';
}

export function deferredEntryKeys(entries, risksPerEntry, keyOf = (target) => target?.url) {
  const keys = new Set();
  for (let index = 0; index < entries.length; index += 1) {
    if (!(risksPerEntry[index] || []).some(isLlmDeferred)) continue;
    const key = String(keyOf(entries[index]?.target) || '').trim();
    if (key) keys.add(key);
  }
  return keys;
}

const LLM_BATCH = 25; // 실행 전체 문맥 후보를 25개 단위로 통합해 LLM 호출 수를 줄인다.

// 한 게시물: 키워드 분류 + 문맥 후보 판별 + 캐시 조회. LLM이 필요한 캐시 미스만 pending으로 돌려준다.
// 캐시 관련 어떤 실패든 classifierHash=null로 두고 실시간 분류로 진행(누락 방지 우선).
async function prepareLocal(comments, target, config, stats, fetchImpl) {
  const out = comments.map((comment) => ({ ...classifyNegativeComment(comment, target), engine: 'keyword' }));
  const reviewIndexes = [];
  // 광고 지면(메타·틱톡·유튜브)은 '모든 댓글이 그 제품 얘기'다. 브랜드명 미언급·신종 표현(예: "수돗물 향")도
  // 놓치지 않게 키워드 게이트를 건너뛰고 전 댓글을 LLM 문맥 판정으로 보낸다(볼륨 적음, 리콜 우선).
  // 감시 대상은 전부 라라스윗 협찬/광고 게시물이므로(게시물 컨텍스트에 브랜드·제품이 매칭됨), 브랜드
  // 무관 욕설·발연기·댓글싸움·정치/연예 언급 같은 '키워드 없는' 부정도 잡도록 브랜드 게시물의 전 댓글을
  // LLM 판정으로 보낸다. 재분류 비용은 캐시가 흡수해 정상 운영에서는 신규 댓글만 실제 호출한다.
  const brandPost = comments.length > 0
    && findEntityContext(comments[0], target).postMatches.length > 0;
  const reviewAll = isAdCommentSource(target)
    || target?.fullContextReview === true
    || target?.ownedChannelBrandHostilityScope === true
    || brandPost;
  for (let index = 0; index < comments.length; index += 1) {
    if (reviewAll || needsContextualReview(comments[index], target)) reviewIndexes.push(index);
  }
  if (!reviewIndexes.length) return { out, pending: [], classifierHash: null };
  if (!hasConfiguredLlmProvider(config)) {
    // 사람 false_positive를 먼저 적용할 수 있도록 pending 형태를 유지한다. 아래 공용 폴백에서
    // 명백 부정만 키워드로 확정하고 나머지는 llm_deferred로 바꾼다.
    return {
      out,
      pending: reviewIndexes.map((index) => ({
        index,
        comment: comments[index],
        cacheFingerprint: null,
        alertFingerprint: commentFingerprint(target, comments[index]),
      })),
      classifierHash: null,
    };
  }

  let classifierHash = null;
  let cacheHits = new Map();
  const cacheFingerprintByIndex = new Map();
  const alertFingerprintByIndex = new Map();
  if (cacheEnabled(config)) {
    try {
      classifierHash = computeClassifierHash(config);
      const reviewItems = reviewIndexes.map((index) => {
        const fingerprint = classificationCacheFingerprint(target, comments[index]);
        cacheFingerprintByIndex.set(index, fingerprint);
        alertFingerprintByIndex.set(index, commentFingerprint(target, comments[index]));
        return { index, fingerprint };
      });
      cacheHits = target?.bypassClassificationCache === true
        ? new Map()
        : await lookupCache(config, reviewItems, classifierHash, fetchImpl);
    } catch {
      classifierHash = null;
      cacheHits = new Map();
    }
  }
  // 이전 해시 판정을 이월한 히트는 현재 해시로 다시 저장한다(cache.js lookupCache 주석).
  const carryForward = [];
  for (const index of reviewIndexes) {
    if (!cacheHits.has(index)) continue;
    const { carriedFromHash, ...hit } = cacheHits.get(index);
    out[index] = { ...hit, entity: { matched: true }, engine: 'llm-cache' };
    const fingerprint = cacheFingerprintByIndex.get(index);
    if (carriedFromHash && fingerprint) carryForward.push({ fingerprint, result: hit });
  }
  if (stats && carryForward.length) stats.cacheCarriedForward = (stats.cacheCarriedForward || 0) + carryForward.length;
  // 12-21 재감사 효율화: 지난 회차 1차 판정을 이미 받았지만 강한 모델 승격만 예산에 밀린 댓글은
  // 1차 LLM을 다시 부르지 않고 그 결과를 이 회차 LLM 결과처럼 써서 바로 승격 대상으로 보낸다.
  const presetIndexes = reviewIndexes.filter((index) => !cacheHits.has(index) && comments[index]?.auditPresetResult);
  for (const index of presetIndexes) {
    out[index] = { ...comments[index].auditPresetResult, entity: { matched: true }, engine: 'llm', auditPreset: true };
  }
  if (stats && presetIndexes.length) stats.auditPresetReused = (stats.auditPresetReused || 0) + presetIndexes.length;
  const missIndexes = reviewIndexes.filter((index) => !cacheHits.has(index) && !comments[index]?.auditPresetResult);
  if (stats) {
    stats.cacheHits = (stats.cacheHits || 0) + cacheHits.size;
    stats.cacheMiss = (stats.cacheMiss || 0) + missIndexes.length;
  }
  const pending = missIndexes.map((index) => ({
    index,
    comment: comments[index],
    cacheFingerprint: cacheFingerprintByIndex.get(index) || null,
    alertFingerprint: alertFingerprintByIndex.get(index) || commentFingerprint(target, comments[index]),
  }));
  return { out, pending, classifierHash, carryForward };
}

// 여러 게시물을 한 번에 분류. 문맥 후보(캐시 미스)를 실행 전체에서 25개 단위로 통합해 LLM에 보낸다.
// 반환: entries와 같은 순서·길이의 결과 배열들(각 out[idx]는 해당 게시물 댓글에 정확히 귀속).
// 어떤 LLM/캐시 실패(호출 실패·부분 응답 누락·JSON 파싱 실패)도 키워드 안전경로로 폴백한다.
export async function classifyTargetsBatched(entries, config, llmClassifier = classifyCommentsLLM, stats = null, fetchImpl = fetch) {
  const prepared = [];
  for (const entry of entries) {
    try {
      prepared.push(await prepareLocal(entry.comments, entry.target, config, stats, fetchImpl));
    } catch {
      // 준비 단계 실패는 그 게시물만 키워드로 폴백(전체 중단 없음).
      const safe = Array.isArray(entry.comments) ? entry.comments : [];
      prepared.push({ out: safe.map((comment) => ({ ...classifyNegativeComment(comment, entry.target), engine: 'keyword' })), pending: [], classifierHash: null });
    }
  }

  // 사람 오탐(false_positive) 지문은 분류기 해시와 무관하게 정상으로 강제(#3). 키워드 알림·LLM 후보
  // 모두 대상. 한 번만 조회(실행 전체), 실패 시 억제 안 함(재알림은 dedup가 막음).
  const kwAlertRefs = [];   // 키워드 단계 알림 위치
  const pendingRefs = [];   // LLM 후보(캐시 미스)
  for (let e = 0; e < prepared.length; e += 1) {
    for (const p of prepared[e].pending) pendingRefs.push({
      entry: e,
      index: p.index,
      comment: p.comment,
      cacheFingerprint: p.cacheFingerprint,
      alertFingerprint: p.alertFingerprint,
    });
    prepared[e].out.forEach((risk, index) => {
      if (risk.alert) kwAlertRefs.push({
        entry: e,
        index,
        alertFingerprint: commentFingerprint(entries[e].target, entries[e].comments[index]),
      });
    });
  }
  let fpSet = new Set();
  if (cacheEnabled(config)) {
    const fps = [...kwAlertRefs, ...pendingRefs].map((r) => r.alertFingerprint).filter(Boolean);
    if (fps.length) {
      try { fpSet = await loadFalsePositives(config, fps, fetchImpl); } catch { fpSet = new Set(); }
    }
  }
  for (const ref of kwAlertRefs) {
    if (ref.alertFingerprint && fpSet.has(ref.alertFingerprint)) prepared[ref.entry].out[ref.index] = humanFalsePositiveResult();
  }

  // 실행 전체 pending 평탄화 — 원 게시물(entry)·댓글 인덱스 귀속 보존. FP 지문은 LLM 제외(정상 강제).
  const flat = [];
  for (const ref of pendingRefs) {
    if (ref.alertFingerprint && fpSet.has(ref.alertFingerprint)) { prepared[ref.entry].out[ref.index] = humanFalsePositiveResult(); continue; }
    flat.push(ref);
  }
  const classifierHash = prepared.find((p) => p.classifierHash)?.classifierHash || null;

  function deferUnresolved(refs) {
    if (!refs.length) return;
    let deferred = 0;
    let immediate = 0;
    for (const ref of refs) {
      const current = prepared[ref.entry].out[ref.index];
      if (current?.alert === true) {
        immediate += 1;
        continue;
      }
      prepared[ref.entry].out[ref.index] = llmDeferredResult(current);
      deferred += 1;
    }
    if (!stats) return;
    stats.keywordFallback = true;
    stats.keywordFallbackBatches = (stats.keywordFallbackBatches || 0) + 1;
    stats.keywordFallbackComments = (stats.keywordFallbackComments || 0) + refs.length;
    stats.keywordImmediateComments = (stats.keywordImmediateComments || 0) + immediate;
    stats.llmDeferredComments = (stats.llmDeferredComments || 0) + deferred;
    if (deferred) stats.llmDeferredBatches = (stats.llmDeferredBatches || 0) + 1;
  }

  const toStore = [];
  const llmConfigured = hasConfiguredLlmProvider(config);
  if (!llmConfigured && flat.length) {
    if (stats) {
      stats.missingKey = true;
      stats.lastFailureCode = 'missing_llm_key';
      stats.lastFailureKind = 'persistent';
      stats.persistentFailures = (stats.persistentFailures || 0) + 1;
    }
    deferUnresolved(flat);
    return prepared.map((p) => p.out);
  }
  // 12-21: 호출부가 마감(classifyDeadlineAt)을 주면 그 뒤로는 새 LLM 호출을 하지 않는다. 남은 건 보류·미승격으로
  // 두고 지금까지 결과를 돌려준다(재감사가 30분 제한에 취소돼 결과를 하나도 못 남기던 문제).
  const deadlineAt = Number(config.classifyDeadlineAt || 0);
  const pastDeadline = () => deadlineAt > 0 && Date.now() >= deadlineAt;
  // 12-22: 1차에 따로 마감을 주면(classifyFirstPassDeadlineAt) 남은 시간은 승격 몫으로 남긴다. 구글 503 재시도로
  // 1차가 마감까지 다 써서 승격이 0건이 되는 회차(1,575건 미검토)를 막는다.
  const firstPassDeadlineAt = Number(config.classifyFirstPassDeadlineAt || 0);
  const pastFirstPassDeadline = () => pastDeadline() || (firstPassDeadlineAt > 0 && Date.now() >= firstPassDeadlineAt);
  for (let start = 0; start < flat.length; start += LLM_BATCH) {
    const slice = flat.slice(start, start + LLM_BATCH);
    if (pastFirstPassDeadline()) {
      if (stats) {
        stats.deadlineSkippedComments = (stats.deadlineSkippedComments || 0) + slice.length;
        stats.deadlineDeferredComments = (stats.deadlineDeferredComments || 0)
          + slice.filter((ref) => prepared[ref.entry].out[ref.index]?.alert !== true).length;
      }
      deferUnresolved(slice);
      continue;
    }
    // 크레딧·키·권한·잘못된 요청 같은 영구 오류는 같은 회차에서 다시 시도해도 회복되지 않는다.
    // 첫 실패 뒤 남은 배치는 호출하지 않고 폴백 수만 정확히 기록한다(400×N 요청 폭주 방지).
    if (stats?.llmCircuitOpen === true) {
      deferUnresolved(slice);
      continue;
    }
    let reviewed = null;
    try {
      reviewed = await llmClassifier(slice.map((s) => ({
        ...s.comment,
        ownedChannelBrandHostilityScope:
          entries[s.entry]?.target?.ownedChannelBrandHostilityScope === true,
        awarenessAdScope:
          entries[s.entry]?.target?.awarenessAdScope === true,
      })), config, undefined, stats);
    } catch {
      reviewed = null; // 호출 실패 → 이 배치는 키워드 유지
    }
    if (!reviewed) {
      deferUnresolved(slice);
      continue; // JSON 파싱 실패 등으로 null → 명백 부정만 키워드 확정, 문맥형은 보류
    }
    const missing = [];
    for (let k = 0; k < slice.length; k += 1) {
      const result = reviewed[k];
      if (!result) { missing.push(slice[k]); continue; }
      const { entry, index, cacheFingerprint } = slice[k];
      prepared[entry].out[index] = { ...result, entity: { matched: true }, engine: 'llm' };
      if (classifierHash && cacheFingerprint) toStore.push({ fingerprint: cacheFingerprint, result });
    }
    // 일부 응답 누락도 정상으로 추측하지 않는다. 누락 슬롯만 보류하고 성공 슬롯은 그대로 보존한다.
    deferUnresolved(missing);
  }
  // A안: 소유채널 브랜드 지목 승격. 약한 1차 LLM이 '정상'으로 본 '브랜드/제품 직접 언급' 소유 댓글만
  // 강한 모델로 2차 판정한다. 대상은 이 회차에 새로 LLM 분류된 건(engine==='llm')뿐이라 캐시 히트는
  // 재승격하지 않는다(매 회차 Anthropic/유료 호출 누수 방지). 승격 결과는 캐시에 반영해 다음 회차엔
  // 히트로 굳고 다시 승격 대상이 되지 않는다. 모델 미설정·키 없음·강한 모델 실패는 모두 무해 통과.
  const escalationModel = String(config.ownedBrandEscalationModel || '').trim();
  const escalationIsAnthropic = /^claude/i.test(escalationModel);
  const escalationKeyReady = escalationModel
    && (escalationIsAnthropic ? Boolean(config.anthropicKey) : Boolean(config.geminiKey));
  {
    const escRefs = [];
    for (let e = 0; e < prepared.length; e += 1) {
      const target = entries[e]?.target || {};
      // 승격 대상 지면: 소유채널 브랜드 적대 스코프 + 인지광고(Meta·TikTok·YouTube 광고, 10-28 확대).
      if (target.ownedChannelBrandHostilityScope !== true && target.awarenessAdScope !== true) continue;
      // 소유 게이트(suppressLowConfidenceOwnerRisks)는 소유채널 run에만 있다. 광고 지면의 1차 '부정'은
      // 그대로 알림되므로 강한 모델로 다시 보낼 이유가 없다(예산 낭비·실패 시 보류 지연만 생김).
      const ownerGateApplies = target.ownedChannelBrandHostilityScope === true && target.awarenessAdScope !== true;
      const comments = Array.isArray(entries[e].comments) ? entries[e].comments : [];
      prepared[e].out.forEach((risk, index) => {
        // 이 회차 LLM으로 새로 분류된 건만. 사람 FP·보류·캐시 히트·키워드는 제외.
        // ① 약한 LLM '정상' → 미탐 구제. ② 약한 LLM '부정'인데 소유 게이트(isHighConfidenceOwnerRisk)가
        // 억제할 건(광고 냉소·경쟁품 비교 등 브랜드 미명시) → 강한 모델이 동의할 때만 살린다
        // (2026-10-12 gXfkWldB0u4: '짜증나게 광고하네…'·'허니버터만하겠냐?'가 약한 LLM 부정→게이트 억제로 공개 잔존).
        if (!risk || risk.engine !== 'llm') return;
        const comment = comments[index];
        if (!comment) return;
        // 재감사가 정책 변경 뒤 옛 판정을 1차로만 다시 보는 댓글: 1차도 정상이면 예전에 강한 모델까지 본 댓글이라
        // 다시 승격하지 않는다(정책 바뀔 때마다 수천 건이 승격 예산을 다시 먹는 것 방지, 12-21).
        if (comment.auditStaleRecheck === true && risk.alert !== true) return;
        if (risk.alert === true && (!ownerGateApplies || isHighConfidenceOwnerRisk(target, comment, risk))) return;
        // 소유채널 미탐은 대부분 우리 브랜드명을 안 부르는 미묘 부정(경쟁제품 우위·짝퉁, 광고 냉소·피로,
        // "알고리즘에서 나가"류)이다. 브랜드 본문언급 여부와 무관하게, 이 회차 LLM '정상'이 된 소유댓글은
        // 전부 강한 모델로 2차 판정한다. 하드넷(engine!=='llm')·캐시 히트·기알림은 위에서 이미 제외돼
        // 대상은 'LLM이 정상이라 흘린 소유 delta 댓글'로 한정 → 강한 모델(무료 티어) 호출량 bounded.
        escRefs.push({ entry: e, index, comment });
      });
    }
    // 승격 대상이 있는데 모델·키가 없으면 조용히 넘어가지 않고 건수를 남긴다(호출부가 degraded로 표면화).
    if (escRefs.length && !escalationKeyReady && stats) {
      stats.ownedEscalationSkipped = (stats.ownedEscalationSkipped || 0) + escRefs.length;
      stats.ownedEscalationSkipReason = escalationModel ? 'escalation_key_missing' : 'escalation_model_unset';
    }
    // 12-21: 예산이 모자라면 앞 묶음만 승격된다. 1차가 '부정'이라 했는데 소유 게이트가 막을 댓글(실제 부정일
    // 가능성이 큼)을 먼저 보내고, 1차 '정상' 구제는 그 뒤로 둔다(순서만 바꿈, 대상은 같음).
    escRefs.sort((x, y) => Number(prepared[y.entry].out[y.index]?.alert === true) - Number(prepared[x.entry].out[x.index]?.alert === true));
    if (escRefs.length && escalationKeyReady) {
      const strongConfig = escalationIsAnthropic
        ? { ...config, llmProvider: 'anthropic', geminiKey: '', anthropicModel: escalationModel }
        // 강한 모델은 모델별 무료 한도가 따로다. 1차 실시간 감시 예산(gemini-request:*)을 갉아먹지 않게
        // 별도 rolling 예산(gemini-escalation:*)으로 센다(gemini-budget.js).
        : { ...config, llmProvider: 'gemini', anthropicKey: '', geminiModel: escalationModel, geminiQuotaClass: 'escalation' };
      // 묶음(25건) 단위로 호출하고 실패를 묶음 안에 가둔다. 11-10~11-12: 269건을 한 번에 넘기면
      // 11개 청크 중 1개의 503(재시도 4회 소진)만으로 성공한 10개 청크 결과까지 전부 버려져
      // 269건 미검토·약한 부정 5~66건 보류 → 공개 재감사 degraded가 하루 걸러 반복됐다.
      const escalationCall = async (refs) => {
        try {
          const result = await llmClassifier(refs.map((r) => ({
            ...r.comment,
            auditPresetResult: undefined,
            // 1차와 같은 지면 정책으로 판정한다(인지광고=엄격 [인지광고], 소유=[소유채널]). 소유 강제 시
            // Meta·TikTok 광고 댓글이 소유채널 정책으로 판정된다.
            ownedChannelBrandHostilityScope: entries[r.entry]?.target?.ownedChannelBrandHostilityScope === true,
            awarenessAdScope: entries[r.entry]?.target?.awarenessAdScope === true,
          })), strongConfig, undefined, stats);
          return Array.isArray(result) ? result : null;
        } catch {
          return null; // 강한 모델 실패 → 그 묶음만 승격 없이 1차 결과 유지.
        }
      };
      const groups = [];
      for (let g = 0; g < escRefs.length; g += ESCALATION_GROUP_SIZE) {
        groups.push({ refs: escRefs.slice(g, g + ESCALATION_GROUP_SIZE), results: null });
      }
      for (const group of groups) {
        if (pastDeadline()) {
          if (stats) stats.deadlineSkippedEscalations = (stats.deadlineSkippedEscalations || 0) + group.refs.length;
          group.deadlineSkipped = true;
          continue;
        }
        group.results = await escalationCall(group.refs);
      }
      // 503 과부하는 수십 초면 풀리는 경우가 많다. 실패 묶음만 한 번 쉬었다 재시도한다.
      // 영구 실패(예산·키·404)로 회로가 열렸으면 재시도해도 소용없으므로 건너뛴다.
      const escProvider = escalationIsAnthropic ? 'anthropic' : 'gemini';
      const failedGroups = groups.filter((g) => !g.results);
      if (failedGroups.length && !stats?.providerCircuit?.[escProvider] && !pastDeadline()) {
        const pauseMs = Math.max(0, Number(config.ownedEscalationRetryPauseMs || 0));
        if (pauseMs) await new Promise((resolve) => setTimeout(resolve, pauseMs));
        for (const group of failedGroups) {
          if (pastDeadline()) break;
          group.results = await escalationCall(group.refs);
          if (stats) stats.ownedEscalationRetriedGroups = (stats.ownedEscalationRetriedGroups || 0) + 1;
          if (group.results && stats) stats.ownedEscalationRecoveredGroups = (stats.ownedEscalationRecoveredGroups || 0) + 1;
        }
      }
      const failedRefs = groups.filter((g) => !g.results).flatMap((g) => g.refs);
      const okPairs = groups.filter((g) => g.results).flatMap((g) => g.refs.map((ref, k) => ({ ref, verdict: g.results[k] })));
      // 실패는 1차 결과를 유지하지만 '무해'하지 않다: 약한 LLM 부정은 소유 게이트에 억제된다.
      // 10-28 확인: gemini-3.1-pro(404)로 승격이 매 회차 실패했는데 LLM health는 1차 성공 때문에 정상이었다.
      if (failedRefs.length) {
        if (stats) {
          stats.ownedEscalationSkipped = (stats.ownedEscalationSkipped || 0) + failedRefs.length;
          stats.ownedEscalationSkipReason = 'escalation_call_failed';
        }
        // 1차 '부정'을 그대로 두면 게이트가 억제하고, 캐시에 굳어 다음 회차엔 승격 대상(engine==='llm')에서도
        // 빠져 영구 공개 잔존한다. 기존 LLM 장애와 같이 보류(scan checkpoint 미갱신)해 다음 회차에 재판정한다.
        // 1차 '정상'은 1차 결과를 유지한다(구제 기회만 놓침, 매 회차 재스캔 비용 방지).
        const deferredCacheFps = new Set();
        let deferred = 0;
        const deadlineRefs = new Set(groups.filter((g) => g.deadlineSkipped).flatMap((g) => g.refs));
        for (const ref of failedRefs) {
          const { entry, index } = ref;
          const current = prepared[entry].out[index];
          if (current?.alert !== true) continue;
          if (stats && deadlineRefs.has(ref)) stats.deadlineDeferredComments = (stats.deadlineDeferredComments || 0) + 1;
          // 재감사는 이 1차 부정을 따로 남겨 다음 회차에 승격만 다시 한다(운영 캐시에는 여전히 저장하지 않음).
          prepared[entry].out[index] = {
            ...llmDeferredResult(current),
            escalationPendingResult: { alert: true, category: current.category, reason: current.reason, priority: current.priority },
          };
          deferredCacheFps.add(classificationCacheFingerprint(entries[entry].target, entries[entry].comments[index]));
          deferred += 1;
        }
        for (let i = toStore.length - 1; i >= 0; i -= 1) {
          if (deferredCacheFps.has(toStore[i].fingerprint)) toStore.splice(i, 1);
        }
        if (stats && deferred) {
          stats.llmDeferredComments = (stats.llmDeferredComments || 0) + deferred;
          stats.llmDeferredBatches = (stats.llmDeferredBatches || 0) + 1;
          stats.ownedEscalationDeferred = (stats.ownedEscalationDeferred || 0) + deferred;
        }
      }
      if (okPairs.length) {
        let promotedCount = 0;
        for (const { ref, verdict } of okPairs) {
          const { entry, index } = ref;
          if (!verdict || verdict.alert !== true) {
            // 강한 모델이 본 뒤 '정상'이면 게이트 억제가 정당하다(run의 미검토 억제 감시가 이 표시를 본다).
            if (verdict) prepared[entry].out[index] = { ...prepared[entry].out[index], ownedEscalationReviewed: true };
            continue;
          }
          const promoted = {
            alert: true,
            category: verdict.category && verdict.category !== '정상댓글' ? verdict.category : '브랜드 적대/조롱',
            reason: String(verdict.reason || '소유채널 부정(강한 모델 승격)'),
            priority: verdict.priority || 'high',
            entity: { matched: true },
            engine: 'llm-strong-owned',
          };
          prepared[entry].out[index] = promoted;
          const cfp = classificationCacheFingerprint(entries[entry].target, entries[entry].comments[index]);
          if (classifierHash && cfp) toStore.push({ fingerprint: cfp, result: promoted });
          promotedCount += 1;
        }
        if (stats) {
          stats.ownedEscalationChecked = (stats.ownedEscalationChecked || 0) + okPairs.length;
          stats.ownedEscalatedAlerts = (stats.ownedEscalatedAlerts || 0) + promotedCount;
        }
      }
    }
  }

  // 감사/진단 실행은 기존 FP·캐시를 읽되 운영 캐시는 변경하지 않는 진짜 read-only 모드다.
  for (const p of prepared) if (Array.isArray(p.carryForward)) toStore.push(...p.carryForward);
  if (classifierHash && toStore.length && config.classificationCacheReadOnly !== true) {
    await storeCache(config, toStore, classifierHash, fetchImpl);
  }

  // 하드 적대 안전망: 소유/광고 지면(스코프) 댓글 중 하드 적대·광고거부 토큰이 든 것은 LLM/캐시가
  // 정상으로 봤어도 부정 확정한다(작은 LLM이 저신호 적대를 놓치는 구조적 누락 방지). 사람 오탐(human-fp)과
  // LLM 보류(llm_deferred)는 건드리지 않는다. 캐시 히트·키워드·LLM 결과 모두에 일관 적용되도록 최종 pass로 둔다.
  for (let e = 0; e < prepared.length; e += 1) {
    if (entries[e]?.target?.ownedChannelBrandHostilityScope !== true) continue;
    const comments = Array.isArray(entries[e].comments) ? entries[e].comments : [];
    prepared[e].out.forEach((risk, index) => {
      // LLM이 이미 alert=true로 봤더라도 카테고리가 후속 owner-risk 허용 목록과 다르면
      // 다시 억제될 수 있다. 하드 토큰은 판정값과 무관하게 전용 엔진으로 승격해
      // 최종 게이트까지 결정성을 보존한다. 사람 FP와 보류만 절대 덮지 않는다.
      if (!risk || risk.engine === 'human-fp' || isLlmDeferred(risk)) return;
      if (!matchesOwnedHardHostility(comments[index]?.text || '')) return;
      prepared[e].out[index] = {
        alert: true,
        category: '브랜드 적대/조롱',
        reason: '광고 지면 적대·광고거부 표현(하드 확정)',
        priority: 'high',
        entity: { matched: true },
        engine: 'keyword-hard-owned',
      };
    });
  }

  // 안전장치: 분류기가 스스로 '정상'으로 분류한 결과는 alert가 true여도 알림·숨김하지 않는다
  // (10-12 인지광고: category=정상인데 숨겨진 9건 — 잡담/긍정 후기 오숨김). 하드넷·사람 FP는 제외.
  for (const p of prepared) {
    p.out.forEach((risk, index) => {
      if (!risk || risk.alert !== true || risk.engine === 'keyword-hard-owned') return;
      const category = String(risk.category || '').replace(/\s+/g, '');
      if (category !== '정상' && category !== '정상댓글') return;
      p.out[index] = { ...risk, alert: false, normalCategoryGuard: true };
    });
  }

  // 12-21 사용자 결정("사람이 보고 판단하게 해"): 광고 댓글의 '타 브랜드 언급'은 숨기지 않는 사람 판단 카드다.
  // 광고가 아닌 지면(위성·협찬·소유)은 예전 기준(다른 브랜드 단순 언급=정상)을 그대로 지킨다.
  for (let e = 0; e < prepared.length; e += 1) {
    const awarenessAd = entries[e]?.target?.awarenessAdScope === true;
    prepared[e].out.forEach((risk, index) => {
      if (!risk || risk.alert !== true || !isHumanReviewOnlyCategory(risk.category)) return;
      if (!awarenessAd) {
        prepared[e].out[index] = { ...risk, alert: false, otherBrandOutsideAdsGuard: true };
        return;
      }
      // 12-22 사용자 결정: 욕이 섞이면 다른 브랜드 이름이 나와도 사람 판단이 아니라 욕설로 보고 봇이 숨긴다.
      if (hasClearProfanity(entries[e]?.comments?.[index]?.text)) {
        prepared[e].out[index] = {
          ...risk,
          category: '욕설/비속어',
          priority: 'high',
          reason: risk.reason ? `욕설 포함 · ${risk.reason}` : '욕설 포함',
          humanReviewOnly: false,
          otherBrandProfanityGuard: true,
        };
        return;
      }
      prepared[e].out[index] = { ...risk, category: OTHER_BRAND_MENTION_CATEGORY, priority: 'normal', humanReviewOnly: true };
    });
  }

  return prepared.map((p) => p.out);
}

// 단일 게시물 편의 래퍼(기존 호출부·테스트 호환). 내부적으로 배치 경로를 재사용.
export async function classifyCommentsHybrid(comments, target, config, llmClassifier = classifyCommentsLLM, stats = null) {
  const [result] = await classifyTargetsBatched([{ comments, target }], config, llmClassifier, stats);
  return result || comments.map((comment) => ({ ...classifyNegativeComment(comment, target), engine: 'keyword' }));
}
