// 내부 DB 라벨로 분류기 few-shot 예시셋을 갱신한다. 사람이 남긴 판정
// ([무시]=정상, 숨김/완료/차단=부정)에서 카테고리 균형·중복 제거로 대표 예시를 뽑아
// src/classifier-exemplars.json에 쓴다. 이 파일이 바뀌면 classifier_hash가 달라져
// 캐시가 무효화되고 다음 회차부터 새 예시로 분류가 보정된다(주간 잡이 커밋).
// ⚠️ 미탐(진짜 악플 놓침)이 최악이므로 정상·부정을 균형 있게 담는다.
//
// ⭐ 사람 판정만 쓴다(2026-12-21). review_decision만 보면 봇 자동숨김·일괄차단이
// 부정 후보의 90% 이상이라, 분류기가 자기 판정을 다시 배우는 자기강화 루프가 된다.
// (12-21 유튜브 인지광고가 옛 댓글을 재판정해 351건을 자동숨김 → 가장 최근 부정 행이라
// 다음 갱신 예시를 거의 독차지할 뻔했다. 그중 다수는 인지광고 전용 엄격 기준이라 전역 예시로 부적합.)
// 규칙은 '봇 이름 제외 목록'이 아니라 '사람으로 확인된 처리자만 허용'이다 — 새 자동화가
// 새 이름을 쓰면 저절로 빠진다. 허용하는 reviewed_by:
//  1) Slack 사용자 ID(^[UW][A-Z0-9]{6,}$, W=Enterprise Grid 사용자): 사람이 Slack 버튼
//     ([무시]·[완료]·[숨김해제]·메타/틱톡 [숨김])을 누른 기록. 라이브 처리기
//     influencer-seeding web/app/api/slack/injibot-action/route.ts → recordReviewDecision(userId).
//  2) 'slack-owner-oauth': 유튜브 카드 [숨김]. 위 처리기는 youtube-owner-comment-hide.yml을
//     dispatch하고 user ID를 남기기 전에 반환하므로, 숨김 실행(youtube-owner-moderation.js
//     persistHiddenRows)이 이 워크플로의 처리자 이름을 남긴다. 이 워크플로는 schedule이 없고
//     Slack [숨김] 버튼과 사람이 고른 댓글의 수동 단건 숨김(manual-organic-hide.mjs 안내)으로만 돈다.
// 제외 예: *-auto-hide·youtube-owner-pending-auto-hide(봇 자동숨김), owner-public-audit(재감사),
// codex-/claude-…(일괄 차단·숨김 도구, 일회성 수기 문자열), auto:comment_gone(댓글 소멸 자동완료).
// 새 '사람' 경로를 만들면 HUMAN_REVIEWER_ACTORS에 명시적으로 추가하고 테스트를 늘린다.
//
// ⭐ 부정 예시의 채널 구성(2026-12-21). 사람 판정 부정은 틱톡·인스타(바이럴 배너·위성) 위주라 그냥 고르면
// 소유 유튜브가 25개 중 2개뿐이었다. 그 셋을 운영 모델로 owned-policy-eval에 돌리니 소유채널 경로가
// 55/69 → 49/69로 나빠졌다(그때 라이브 셋은 봇이 숨긴 소유 유튜브 부정 20개). 소유 유튜브는 채널 전용
// 엄격 정책이 있고 댓글량도 커서, 부정 예시의 ownedNegativeShare만큼을 소유 유튜브 사람 판정으로 먼저
// 채운다(모자라면 다른 채널로, 다른 채널이 모자라면 소유 유튜브로 메운다). 정상 예시는 문제가 없어 그대로다.
//
// ⭐ 평가셋 누수 방지(2026-12-21). owned-policy-eval 골든셋(test/fixtures/owned-channel-policy-golden.json)의
// 부정 문항 대부분이 바로 이 사람 판정에서 왔다. 그대로 예시에 넣으면 모델이 답을 보고 시험을 치는 셈이라
// 검사가 무의미해진다. 골든 문항과 같은(또는 한쪽이 다른 쪽을 품는) 댓글은 예시 후보에서 뺀다.
// 골든셋을 못 읽으면 조용히 넘어가지 않고 실패한다.
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { kstDateKey } from '../src/schedule.js';

const NORMAL_DECISIONS = ['false_positive', 'ignore', 'unhide'];
const NEGATIVE_DECISIONS = ['hidden', 'hide', 'complete', 'author_banned'];

const SLACK_USER_ID = /^[UW][A-Z0-9]{6,}$/;
export const HUMAN_REVIEWER_ACTORS = new Set(['slack-owner-oauth']);

export function isHumanReviewer(reviewedBy) {
  const actor = clean(reviewedBy);
  return SLACK_USER_ID.test(actor) || HUMAN_REVIEWER_ACTORS.has(actor);
}

export const OWNED_CHANNEL_CATEGORY = '소유 YouTube';
export const DEFAULT_OWNED_NEGATIVE_SHARE = 0.8; // 12-21 비교: 0.5는 소유 골든에서 더 틀렸고 0.8이 평균 비교를 통과(워크플로 머리말)
const GOLDEN_URL = new URL('../test/fixtures/owned-channel-policy-golden.json', import.meta.url);

function normText(text) {
  return clean(text).normalize('NFC').replace(/\s+/g, ' ').toLowerCase();
}

// 같은 댓글이거나, 8자 이상인 한쪽이 다른 쪽에 통째로 들어 있으면 겹친다고 본다.
export function overlapsAny(text, excludeNorms) {
  const t = normText(text);
  if (!t) return false;
  return excludeNorms.some((g) => g && (g === t || (t.length >= 8 && g.includes(t)) || (g.length >= 8 && t.includes(g))));
}

export function loadGoldenTexts(url = GOLDEN_URL) {
  const raw = JSON.parse(readFileSync(url, 'utf8'));
  const texts = (Array.isArray(raw?.cases) ? raw.cases : []).map((item) => clean(item?.text)).filter(Boolean);
  if (!texts.length) throw new Error('owned-policy-eval 골든셋이 비어 있어 평가셋 누수 방지를 할 수 없다');
  return texts;
}

function isOwnedChannel(row) {
  return clean(row?.channel_category) === OWNED_CHANNEL_CATEGORY;
}

function curatedKey(row) {
  return clean(row?.comment_text).replace(/\s+/g, ' ').slice(0, 70).toLowerCase();
}

function envFrom(text) {
  const env = {};
  for (const line of String(text).split(/\r?\n/)) {
    const m = line.match(/^([A-Z0-9_]+)=(.*)$/);
    if (m) env[m[1]] = m[2];
  }
  return env;
}

function loadEnv() {
  const env = { ...process.env };
  if (!env.SUPABASE_URL || !env.SUPABASE_SERVICE_ROLE_KEY) {
    try {
      const dotenv = envFrom(readFileSync(fileURLToPath(new URL('../.env', import.meta.url)), 'utf8'));
      for (const [k, v] of Object.entries(dotenv)) if (!env[k]) env[k] = v;
    } catch { /* no .env (CI uses real env) */ }
  }
  return env;
}

function clean(v) { return String(v == null ? '' : v).trim(); }

function required(env, name) {
  const v = clean(env[name]);
  if (!v) throw new Error(`Missing environment variable: ${name}`);
  return v;
}

// 카테고리 라운드로빈으로 다양성 확보 + 중복 제거 + 짧게. cap개까지.
export function curate(rows, cap) {
  const byCategory = new Map();
  const seen = new Set();
  for (const row of rows) {
    const text = clean(row.comment_text).replace(/\s+/g, ' ').slice(0, 70);
    if (!text || text.length < 2) continue;
    const key = text.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    const category = clean(row.category) || '(미분류)';
    if (!byCategory.has(category)) byCategory.set(category, []);
    byCategory.get(category).push(text);
  }
  const buckets = [...byCategory.values()];
  const out = [];
  for (let i = 0; out.length < cap && buckets.some((b) => b.length); i += 1) {
    for (const bucket of buckets) {
      if (out.length >= cap) break;
      if (bucket.length) out.push(bucket.shift());
    }
    if (i > cap + 5) break;
  }
  // localeCompare는 runner OS/ICU에 따라 한글·외국어 순서가 달라져, 내용이 같은데도
  // 주간 잡이 불필요한 커밋을 만들 수 있다. 코드포인트 순서로 고정한다.
  return out.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

// 부정 예시용: 소유 유튜브 몫(round(cap×share))을 먼저 고르고 나머지를 다른 채널에서 고른다.
// 다른 채널이 모자라면 소유 유튜브로 더 채운다(소유가 모자라면 다른 채널이 그만큼 더 가져간다).
// 묶음 안에서는 curate(카테고리 라운드로빈·중복 제거)를 그대로 쓰고, 묶음 사이 중복도 뺀다.
export function curateWithOwnedShare(rows, cap, share, stats = null) {
  const owned = rows.filter(isOwnedChannel);
  const other = rows.filter((row) => !isOwnedChannel(row));
  const quota = Math.max(0, Math.min(cap, Math.round(cap * (Number(share) || 0))));
  const pick = (ownedCap) => {
    const ownedPicked = curate(owned, ownedCap);
    const taken = new Set(ownedPicked.map((text) => text.toLowerCase()));
    const otherPicked = curate(other.filter((row) => !taken.has(curatedKey(row))), cap - ownedPicked.length);
    return [ownedPicked, otherPicked];
  };
  let [ownedPicked, otherPicked] = pick(quota);
  if (ownedPicked.length + otherPicked.length < cap) [ownedPicked, otherPicked] = pick(cap - otherPicked.length);
  if (stats) stats.ownedNegativeCandidates = ownedPicked.length;
  return [...ownedPicked, ...otherPicked].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

function exemplarVersion(normal, negative) {
  return createHash('sha256')
    .update(JSON.stringify({ normal, negative }))
    .digest('hex');
}

function reviewedAtMs(row) {
  const ms = Date.parse(row?.reviewed_at || '');
  return Number.isFinite(ms) ? ms : -Infinity;
}

function compareIdDesc(a, b) {
  const x = Number(a?.id);
  const y = Number(b?.id);
  if (Number.isFinite(x) && Number.isFinite(y)) return y - x;
  const sx = clean(a?.id);
  const sy = clean(b?.id);
  return sx < sy ? 1 : sx > sy ? -1 : 0;
}

// 사람 판정 행만, 최신 판정 우선(reviewed_at 내림차순, 같은 시각은 id 내림차순)으로 고정한다.
// 일괄 처리는 수백 행이 같은 reviewed_at을 가져서, 동률을 그대로 두면 회차마다 고르는 예시가
// 달라지고(→ 불필요한 커밋·캐시 무효화) 페이지 경계에서 행이 빠지거나 겹칠 수 있다.
export function humanLabeledRows(rows) {
  return (Array.isArray(rows) ? rows : [])
    .filter((row) => isHumanReviewer(row?.reviewed_by))
    .sort((a, b) => (reviewedAtMs(b) - reviewedAtMs(a)) || compareIdDesc(a, b));
}

export function buildExemplarPayload(normalRows, negativeRows, {
  cap = 25,
  lookbackDays = 120,
  generatedAt = kstDateKey(Date.now()),
  previous = null,
  ownedNegativeShare = DEFAULT_OWNED_NEGATIVE_SHARE,
  excludeTexts = [],
  stats = null,
} = {}) {
  const excludeNorms = excludeTexts.map(normText).filter(Boolean);
  const usable = (rows) => humanLabeledRows(rows).filter((row) => !overlapsAny(row?.comment_text, excludeNorms));
  const normalUsable = usable(normalRows);
  const negativeUsable = usable(negativeRows);
  if (stats) {
    stats.goldenExcludedNormal = humanLabeledRows(normalRows).length - normalUsable.length;
    stats.goldenExcludedNegative = humanLabeledRows(negativeRows).length - negativeUsable.length;
  }
  const normalCandidates = curate(normalUsable, cap);
  const negativeCandidates = curateWithOwnedShare(negativeUsable, cap, ownedNegativeShare, stats);
  // 정상·부정 균형은 권고가 아니라 불변식이다. 한쪽 표본이 적으면 많은 쪽도
  // 같은 수로 줄여, 오탐 완화 예시가 부정 recall을 압도하지 않게 한다.
  const balancedCount = Math.min(normalCandidates.length, negativeCandidates.length);
  const normal = normalCandidates.slice(0, balancedCount);
  const negative = negativeCandidates.slice(0, balancedCount);
  const version = exemplarVersion(normal, negative);
  const previousVersion = clean(previous?.version);
  const previousGeneratedAt = clean(previous?.generatedAt);
  return {
    version,
    // 실제 예시가 그대로면 생성일도 보존해 매주 무의미한 커밋을 만들지 않는다.
    generatedAt: previousVersion === version && previousGeneratedAt ? previousGeneratedAt : generatedAt,
    lookbackDays,
    normal,
    negative,
  };
}

// 처리자(reviewed_by)까지 읽어 온다. 사람 판정 거르기는 buildExemplarPayload가 한 곳에서 한다.
export async function loadLabeled(env, decisions, sinceIso, fetchImpl = fetch) {
  const base = required(env, 'SUPABASE_URL').replace(/\/$/, '');
  const key = required(env, 'SUPABASE_SERVICE_ROLE_KEY');
  const rows = [];
  for (let offset = 0; ; offset += 1000) {
    const url = `${base}/rest/v1/negative_comment_alerts`
      + '?select=id,category,channel_category,comment_text,review_decision,reviewed_by,reviewed_at'
      + `&review_decision=in.(${decisions.join(',')})`
      + `&reviewed_at=gte.${encodeURIComponent(sinceIso)}`
      // id로 동률을 끊어야 offset 페이지가 결정적이다(같은 reviewed_at 행이 수백 개).
      + `&order=reviewed_at.desc,id.desc&offset=${offset}&limit=1000`;
    const res = await fetchImpl(url, { headers: { apikey: key, Authorization: `Bearer ${key}` } });
    if (!res.ok) throw new Error(`Supabase load failed (${res.status})`);
    const page = await res.json();
    rows.push(...page);
    if (page.length < 1000) break;
  }
  return rows;
}

async function main() {
  // --dry-run: DB는 읽기만 하고 파일은 쓰지 않는다(선택 결과 점검용).
  const dryRun = process.argv.includes('--dry-run');
  const env = loadEnv();
  const lookbackDays = Number(env.CLASSIFIER_EXEMPLAR_LOOKBACK_DAYS || 120);
  const cap = Number(env.CLASSIFIER_EXEMPLAR_CAP || 25);
  const sinceIso = new Date(Date.now() - lookbackDays * 24 * 60 * 60 * 1000).toISOString();
  const normalRows = await loadLabeled(env, NORMAL_DECISIONS, sinceIso);
  const negativeRows = await loadLabeled(env, NEGATIVE_DECISIONS, sinceIso);
  const outPath = fileURLToPath(new URL('../src/classifier-exemplars.json', import.meta.url));
  let previous = null;
  try { previous = JSON.parse(readFileSync(outPath, 'utf8')); } catch { /* first snapshot */ }
  const excludeTexts = loadGoldenTexts();
  const stats = {};
  const payload = buildExemplarPayload(normalRows, negativeRows, { cap, lookbackDays, previous, excludeTexts, stats });
  if (!dryRun) writeFileSync(outPath, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
  console.log(JSON.stringify({
    dryRun,
    normalCandidates: normalRows.length,
    negativeCandidates: negativeRows.length,
    humanNormalCandidates: humanLabeledRows(normalRows).length,
    humanNegativeCandidates: humanLabeledRows(negativeRows).length,
    goldenTexts: excludeTexts.length,
    goldenExcludedNormal: stats.goldenExcludedNormal,
    goldenExcludedNegative: stats.goldenExcludedNegative,
    ownedNegativeCandidates: stats.ownedNegativeCandidates,
    normal: payload.normal.length,
    negative: payload.negative.length,
    changed: clean(previous?.version) !== payload.version,
    out: dryRun ? null : 'src/classifier-exemplars.json',
  }, null, 2));
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  main().catch((error) => { console.error(error.message); process.exitCode = 1; });
}
