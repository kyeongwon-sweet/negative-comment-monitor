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
} = {}) {
  const normalCandidates = curate(humanLabeledRows(normalRows), cap);
  const negativeCandidates = curate(humanLabeledRows(negativeRows), cap);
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
      + '?select=id,category,comment_text,review_decision,reviewed_by,reviewed_at'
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
  const payload = buildExemplarPayload(normalRows, negativeRows, { cap, lookbackDays, previous });
  if (!dryRun) writeFileSync(outPath, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
  console.log(JSON.stringify({
    dryRun,
    normalCandidates: normalRows.length,
    negativeCandidates: negativeRows.length,
    humanNormalCandidates: humanLabeledRows(normalRows).length,
    humanNegativeCandidates: humanLabeledRows(negativeRows).length,
    normal: payload.normal.length,
    negative: payload.negative.length,
    changed: clean(previous?.version) !== payload.version,
    out: dryRun ? null : 'src/classifier-exemplars.json',
  }, null, 2));
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  main().catch((error) => { console.error(error.message); process.exitCode = 1; });
}
