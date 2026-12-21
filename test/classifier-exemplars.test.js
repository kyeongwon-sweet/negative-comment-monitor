import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  HUMAN_REVIEWER_ACTORS,
  OWNED_CHANNEL_CATEGORY,
  buildExemplarPayload,
  curate,
  curateWithOwnedShare,
  humanLabeledRows,
  isHumanReviewer,
  loadGoldenTexts,
  loadLabeled,
  overlapsAny,
} from '../scripts/refresh-classifier-exemplars.mjs';

test('curate: 중복 제거 + 카테고리 라운드로빈 다양성 + cap 준수', () => {
  const rows = [
    { category: 'A', comment_text: '가나다' },
    { category: 'A', comment_text: '가나다' }, // 중복
    { category: 'A', comment_text: '가나다2' },
    { category: 'A', comment_text: '가나다3' },
    { category: 'B', comment_text: '라마바' },
    { category: 'B', comment_text: '라마바2' },
    { category: 'C', comment_text: '' }, // 빈 텍스트 제외
    { category: 'C', comment_text: '사아자' },
  ];
  const out = curate(rows, 4);
  assert.equal(out.length, 4);
  assert.equal(new Set(out).size, 4); // 중복 없음
  // 라운드로빈이라 A만 4개가 아니라 여러 카테고리가 섞인다
  assert.ok(out.includes('라마바') || out.includes('사아자'));
});

test('curate: cap 이상 요청해도 있는 만큼만, 정렬된 결과(1글자는 제외)', () => {
  const rows = [
    { category: 'A', comment_text: '나나' },
    { category: 'A', comment_text: '가가' },
    { category: 'A', comment_text: '자' }, // 1글자 → 제외
  ];
  const out = curate(rows, 10);
  assert.deepEqual(out, ['가가', '나나']);
});

test('classifier-exemplars.json은 유효한 균형 셋(정상·부정 둘 다 있거나 둘 다 비어있음)', () => {
  const url = new URL('../src/classifier-exemplars.json', import.meta.url);
  const ex = JSON.parse(readFileSync(url, 'utf8'));
  assert.ok(Array.isArray(ex.normal) && Array.isArray(ex.negative));
  // 미탐 방지 불변식: 존재 여부뿐 아니라 개수도 정확히 같아야 한다.
  assert.equal(ex.normal.length, ex.negative.length);
});

// 가짜 Slack 사용자 ID(실제 사람 ID를 테스트에 박지 않는다).
const HUMAN = 'U0TESTUSER1';

test('buildExemplarPayload: 적은 라벨 쪽에 맞춰 정상·부정을 정확히 균형화한다', () => {
  const normalRows = [
    { category: '정상', comment_text: '정상 하나', reviewed_by: HUMAN },
    { category: '정상', comment_text: '정상 둘', reviewed_by: HUMAN },
  ];
  const negativeRows = [
    { category: '부정', comment_text: '부정 하나', reviewed_by: HUMAN },
    { category: '부정', comment_text: '부정 둘', reviewed_by: HUMAN },
    { category: '부정', comment_text: '부정 셋', reviewed_by: HUMAN },
  ];
  const out = buildExemplarPayload(normalRows, negativeRows, { cap: 25, generatedAt: '2026-09-11' });
  assert.equal(out.normal.length, 2);
  assert.equal(out.negative.length, 2);
  assert.match(out.version, /^[a-f0-9]{64}$/);
});

test('buildExemplarPayload: 예시가 같으면 생성일·버전을 보존하고 내용 변경 때만 버전이 바뀐다', () => {
  const normal = [{ category: '정상', comment_text: '좋은 댓글', reviewed_by: HUMAN }];
  const negative = [{ category: '부정', comment_text: '나쁜 댓글', reviewed_by: HUMAN }];
  const first = buildExemplarPayload(normal, negative, { generatedAt: '2026-09-10' });
  const same = buildExemplarPayload(normal, negative, { generatedAt: '2026-09-11', previous: first });
  assert.equal(same.version, first.version);
  assert.equal(same.generatedAt, '2026-09-10');
  const changed = buildExemplarPayload(normal, [{ category: '부정', comment_text: '더 나쁜 댓글', reviewed_by: HUMAN }], {
    generatedAt: '2026-09-11', previous: first,
  });
  assert.notEqual(changed.version, first.version);
  assert.equal(changed.generatedAt, '2026-09-11');
});

// ── 사람 판정만 예시로(2026-12-21): 봇 자동숨김을 다시 배우는 자기강화 루프 차단 ──

// 2026-08-23~12-21 DB에서 실제로 보인 '사람 아님' 처리자 값 전부(+ 코드상 봇 이름, 섞인 사람 ID는 가짜로).
const NON_HUMAN_ACTORS = [
  'youtube-auto-hide-owner-oauth',
  'youtube-owner-channel-auto-hide',
  'meta_ads-auto-hide',
  'youtube-owner-pending-auto-hide',
  'claude-repeat-offender-bulk-ban',
  'tiktok_ads-auto-hide',
  'claude-studio-hidden-user',
  'claude-verified-hidden',
  'youtube-organic-satellite-auto-hide',
  'codex-repeat-offender-bulk-ban',
  'user-approved-bulk-hide-20261103',
  'claude-repeat-offender-ban-backfill',
  'claude-session (approved by U0FAKEID42)',
  'claude-account-terminated-by-google',
  'claude:studio-hidden-user',
  'codex-studio-delete',
  'claude:manual-restore',
  'claude:manual-keep',
  'claude:otherperson-relax',
  'owner-public-audit',
  'auto:comment_gone',
  'codex-bulk-owner-oauth',
  'youtube-owner-hide-unverified',
  'codex-single-tiktok-hide',
  'bulk-tiktok-hide',
  'codex-repeat-offender-ban',
];

test('isHumanReviewer: Slack 사용자 ID와 확인된 사람 경로(slack-owner-oauth)만 허용한다', () => {
  for (const actor of [HUMAN, 'U0FAKEID42', 'W0FAKEID43', ' U0FAKEID44 ', 'slack-owner-oauth']) {
    assert.equal(isHumanReviewer(actor), true, actor);
  }
  for (const actor of [...NON_HUMAN_ACTORS, null, undefined, '', 'u0fakeid42', 'U12345', 'B0FAKEBOT1', 'slack-owner-oauth-bot']) {
    assert.equal(isHumanReviewer(actor), false, String(actor));
  }
});

test('12-21 재현: 최근 봇 자동숨김이 아무리 많고 최신이어도 예시는 사람 판정에서만 나온다', () => {
  const botNegatives = Array.from({ length: 351 }, (_, i) => ({
    id: 900000 + i,
    category: i % 2 ? '브랜드 적대/조롱' : '광고/바이럴 의심',
    comment_text: `봇 자동숨김 옛 댓글 ${i}`,
    review_decision: 'hidden',
    reviewed_by: 'youtube-auto-hide-owner-oauth',
    reviewed_at: '2026-12-21T02:05:00Z',
  }));
  const humanNegatives = [
    { id: 10, category: '제품 불만', comment_text: '사람이 완료한 부정', review_decision: 'complete', reviewed_by: HUMAN, reviewed_at: '2026-10-01T00:00:00Z' },
    { id: 11, category: '브랜드 적대/조롱', comment_text: '사람이 숨긴 부정', review_decision: 'hidden', reviewed_by: 'slack-owner-oauth', reviewed_at: '2026-10-02T00:00:00Z' },
  ];
  const normalRows = [
    { id: 20, category: '브랜드 적대/조롱', comment_text: '사람이 무시한 정상 하나', review_decision: 'false_positive', reviewed_by: HUMAN, reviewed_at: '2026-11-01T00:00:00Z' },
    { id: 21, category: '제품 불만', comment_text: '사람이 무시한 정상 둘', review_decision: 'false_positive', reviewed_by: HUMAN, reviewed_at: '2026-11-02T00:00:00Z' },
    { id: 22, category: '제품 불만', comment_text: '세션이 기록한 정상', review_decision: 'false_positive', reviewed_by: 'claude:manual-keep', reviewed_at: '2026-12-01T00:00:00Z' },
  ];
  const out = buildExemplarPayload(normalRows, [...botNegatives, ...humanNegatives], { cap: 25, generatedAt: '2026-12-21' });
  assert.deepEqual(out.negative, ['사람이 숨긴 부정', '사람이 완료한 부정']);
  assert.deepEqual(out.normal, ['사람이 무시한 정상 둘', '사람이 무시한 정상 하나']);
  assert.equal(out.normal.length, out.negative.length);
});

test('사람 판정이 한쪽에만 있으면 균형 불변식대로 둘 다 비운다(llm.js는 이때 예시를 주입하지 않음)', () => {
  const normalRows = [{ id: 1, category: '정상', comment_text: '사람 정상', reviewed_by: HUMAN, reviewed_at: '2026-12-01T00:00:00Z' }];
  const negativeRows = [{ id: 2, category: '부정', comment_text: '봇 부정', reviewed_by: 'meta_ads-auto-hide', reviewed_at: '2026-12-02T00:00:00Z' }];
  const out = buildExemplarPayload(normalRows, negativeRows, { generatedAt: '2026-12-21' });
  assert.deepEqual(out.normal, []);
  assert.deepEqual(out.negative, []);
});

test('humanLabeledRows: 최신 판정 우선, 같은 시각은 id 내림차순으로 고정(입력 순서와 무관)', () => {
  const rows = [
    { id: 5, comment_text: 'a', reviewed_by: HUMAN, reviewed_at: '2026-12-01T00:00:00Z' },
    { id: 9, comment_text: 'b', reviewed_by: HUMAN, reviewed_at: '2026-12-01T00:00:00Z' },
    { id: 7, comment_text: 'c', reviewed_by: HUMAN, reviewed_at: '2026-12-03T00:00:00Z' },
    { id: 8, comment_text: 'bot', reviewed_by: 'youtube-owner-channel-auto-hide', reviewed_at: '2026-12-04T00:00:00Z' },
    { id: 6, comment_text: 'd', reviewed_by: HUMAN, reviewed_at: null },
  ];
  const ids = (list) => humanLabeledRows(list).map((row) => row.id);
  assert.deepEqual(ids(rows), [7, 9, 5, 6]);
  assert.deepEqual(ids([...rows].reverse()), [7, 9, 5, 6]);
});

test('buildExemplarPayload: 같은 행을 순서만 섞어 넣어도 같은 예시·버전(동률 시각에서도 결정적)', () => {
  const tie = '2026-12-21T02:05:00Z';
  const makeRows = (prefix) => Array.from({ length: 40 }, (_, i) => ({
    id: 1000 + i,
    category: ['광고/바이럴 의심', '제품 불만', '브랜드 적대/조롱'][i % 3],
    comment_text: `${prefix} ${i}`,
    reviewed_by: HUMAN,
    reviewed_at: i < 30 ? tie : '2026-12-01T00:00:00Z',
  }));
  const normal = makeRows('정상');
  const negative = makeRows('부정');
  const shuffle = (list) => list.map((row, i) => [((i * 7919) % 97), row]).sort((a, b) => a[0] - b[0]).map(([, row]) => row);
  const first = buildExemplarPayload(normal, negative, { cap: 10, generatedAt: '2026-12-21' });
  const second = buildExemplarPayload(shuffle(normal), shuffle(negative).reverse(), { cap: 10, generatedAt: '2026-12-21' });
  assert.equal(first.normal.length, 10);
  assert.deepEqual(second, first);
});

test('buildExemplarPayload: 생성일 기본값은 KST 날짜다(05:47 KST 실행이 UTC로 전날 찍히던 것)', (t) => {
  // Date 전체(생성자+Date.now)를 고정한다. Date.now만 바꾸면 `new Date()` 기반 UTC 구현이
  // 실제 시계 덕에 우연히 통과할 수 있다(실제로 그랬다).
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-12-20T20:47:21Z') }); // = 2026-12-21 05:47 KST
  const rows = [{ id: 1, category: 'x', comment_text: '예시 하나', reviewed_by: HUMAN, reviewed_at: '2026-12-20T00:00:00Z' }];
  assert.equal(buildExemplarPayload(rows, rows).generatedAt, '2026-12-21');
});

test('loadLabeled: 처리자·id까지 읽고 id로 동률을 끊어 1,000행 너머까지 페이지를 넘긴다', async () => {
  const urls = [];
  const fetchImpl = async (url) => {
    urls.push(String(url));
    const offset = Number(new URL(url).searchParams.get('offset'));
    const size = offset === 0 ? 1000 : 3;
    return { ok: true, json: async () => Array.from({ length: size }, (_, i) => ({ id: offset + i })) };
  };
  const env = { SUPABASE_URL: 'https://example.supabase.co/', SUPABASE_SERVICE_ROLE_KEY: 'test-key' };
  const rows = await loadLabeled(env, ['hidden', 'complete'], '2026-08-23T00:00:00.000Z', fetchImpl);
  assert.equal(rows.length, 1003);
  assert.equal(urls.length, 2);
  const first = new URL(urls[0]);
  assert.deepEqual(first.searchParams.get('select').split(',').sort(),
    ['category', 'channel_category', 'comment_text', 'id', 'review_decision', 'reviewed_at', 'reviewed_by']);
  assert.equal(first.searchParams.get('order'), 'reviewed_at.desc,id.desc');
  assert.equal(first.searchParams.get('review_decision'), 'in.(hidden,complete)');
  assert.equal(new URL(urls[1]).searchParams.get('offset'), '1000');
});

// 처리자 이름 계약: 'slack-owner-oauth'가 사람 판정이라는 전제는 이 워크플로가 사람만 실행할 때만 참이다.
function workflowText(name) {
  return readFileSync(new URL(`../.github/workflows/${name}`, import.meta.url), 'utf8');
}

function workflowActors(text) {
  return [...text.matchAll(/^\s*([A-Z0-9_]*_ACTOR):\s*(.+?)\s*$/gm)]
    .map((m) => m[2].replace(/^['"]|['"]$/g, ''));
}

test('계약: 유튜브 단건 숨김 워크플로는 사람만 실행(예약 없음)하고 그 처리자 이름이 사람 허용값이다', () => {
  const text = workflowText('youtube-owner-comment-hide.yml');
  assert.match(text, /workflow_dispatch:/);
  assert.doesNotMatch(text, /^\s*(schedule|workflow_run|push|pull_request):/m);
  const actors = workflowActors(text);
  assert.deepEqual(actors, ['slack-owner-oauth']);
  assert.ok(actors.every((actor) => HUMAN_REVIEWER_ACTORS.has(actor)));
});

test('계약: 다른 모든 워크플로의 처리자 이름(*_ACTOR)은 사람 판정으로 세지 않는다', () => {
  const dir = new URL('../.github/workflows/', import.meta.url);
  const seen = [];
  for (const name of readdirSync(dir).filter((f) => f.endsWith('.yml') && f !== 'youtube-owner-comment-hide.yml')) {
    for (const actor of workflowActors(workflowText(name))) {
      seen.push(`${name}:${actor}`);
      assert.equal(isHumanReviewer(actor), false, `${name}: ${actor}`);
    }
  }
  assert.ok(seen.length >= 4, `expected bot actors in workflows, saw ${seen.join(', ')}`);
});

test('계약: src의 봇 처리자 기본값은 사람 허용 이름(slack-owner-oauth 등)을 재사용하지 않는다', () => {
  const dir = new URL('../src/', import.meta.url);
  const literals = [];
  for (const name of readdirSync(dir).filter((f) => f.endsWith('.js'))) {
    const text = readFileSync(new URL(name, dir), 'utf8');
    for (const m of text.matchAll(/(?:\bactor:\s*|_ACTOR\s*\|\|\s*|reviewed_by:\s*|_ACTOR\s*=\s*)'([^']+)'/g)) {
      literals.push([name, m[1]]);
    }
  }
  assert.ok(literals.length >= 8, `expected actor literals in src, saw ${literals.length}`);
  for (const [name, actor] of literals) {
    assert.equal(HUMAN_REVIEWER_ACTORS.has(actor), false, `${name}: ${actor}`);
  }
});

test('계약: 예시 자동 교체는 12-21부터 멈춤 — 예약 실행이 없고, 수동 실행은 apply를 켜야만 파일을 쓴다', () => {
  // 사람 판정만 고른 셋이 owned-policy-eval 소유 경로에서 55→49로 나빠져 보류했다(워크플로 머리말 참고).
  // 다시 켤 때는 같은 날 지금 셋과 새 셋을 owned-policy-eval로 비교해 나빠지지 않음을 확인한 뒤 이 테스트를 고친다.
  const text = workflowText('refresh-classifier-exemplars.yml').replace(/\r\n/g, '\n');
  assert.doesNotMatch(text, /^\s*(schedule|workflow_run|push):/m);
  assert.match(text, /^\s*workflow_dispatch:/m);
  const apply = text.match(/^\s*apply:\n((?:[ \t]+.*\n)+)/m);
  assert.ok(apply, '수동 실행에 apply 입력이 있어야 한다');
  assert.match(apply[1], /^\s+type: boolean$/m);
  assert.match(apply[1], /^\s+default: false$/m);
  assert.match(
    text,
    /npm run refresh:classifier-exemplars -- \$\{\{ github\.event_name == 'workflow_dispatch' && !inputs\.apply && '--dry-run' \|\| '' \}\}/,
  );
});

test('평가셋 누수 방지: 골든 문항과 같거나 서로 품는 댓글은 예시에서 빠진다(짧은 문장은 똑같을 때만)', () => {
  const golden = ['이거 중국산 아니에요? 원산지 좀', '광고네'];
  const row = (id, text) => ({ id, category: 'c', comment_text: text, reviewed_by: HUMAN, reviewed_at: '2026-12-20T00:00:00Z' });
  const negatives = [
    row(1, '이거 중국산 아니에요? 원산지 좀'), // 같음 → 제외
    row(2, '  이거  중국산 아니에요?  원산지 좀 알려줘요 '), // 골든을 통째로 품음 → 제외
    row(3, '중국산 아니에요?'), // 8자 이상이 골든에 통째로 들어감 → 제외
    row(4, '광고네요 진짜'), // 짧은 골든(3자)은 똑같을 때만 뺀다 → 남음
    row(5, '광고네'), // 같음 → 제외
    row(6, '맛있어 보여요'), // 무관 → 남음
  ];
  const normals = [row(11, '정상 하나'), row(12, '정상 둘'), row(13, '정상 셋')];
  const stats = {};
  const payload = buildExemplarPayload(normals, negatives, { cap: 10, excludeTexts: golden, stats });
  assert.deepEqual(payload.negative, ['광고네요 진짜', '맛있어 보여요']);
  assert.equal(stats.goldenExcludedNegative, 4);
  assert.equal(stats.goldenExcludedNormal, 0);
});

test('부정 예시: 소유 유튜브 몫을 먼저 채우고, 한쪽이 모자라면 다른 쪽으로 메운다(묶음 사이 중복 제거)', () => {
  const row = (id, text, channel) => ({ id, category: `c${id % 3}`, channel_category: channel, comment_text: text });
  const owned = (n) => Array.from({ length: n }, (_, i) => row(100 + i, `소유 부정 ${i}`, OWNED_CHANNEL_CATEGORY));
  const other = (n) => Array.from({ length: n }, (_, i) => row(500 + i, `틱톡 부정 ${i}`, '바이럴 (배너)'));
  const ownedCount = (texts) => texts.filter((text) => text.startsWith('소유')).length;
  const stats = {};
  const half = curateWithOwnedShare([...owned(20), ...other(20)], 10, 0.5, stats);
  assert.equal(half.length, 10);
  assert.equal(ownedCount(half), 5);
  assert.equal(stats.ownedNegativeCandidates, 5);
  assert.equal(ownedCount(curateWithOwnedShare([...owned(20), ...other(20)], 10, 0.8)), 8);
  const scarceOwned = curateWithOwnedShare([...owned(2), ...other(20)], 10, 0.5);
  assert.deepEqual([scarceOwned.length, ownedCount(scarceOwned)], [10, 2]);
  const scarceOther = curateWithOwnedShare([...owned(20), ...other(3)], 10, 0.5);
  assert.deepEqual([scarceOther.length, ownedCount(scarceOther)], [10, 7]);
  const dup = curateWithOwnedShare([
    row(1, '같은 글', OWNED_CHANNEL_CATEGORY),
    row(2, '같은 글', '위성채널'),
    row(3, '다른 글', '위성채널'),
  ], 10, 0.5);
  assert.deepEqual(dup, ['같은 글', '다른 글']);
});

test('buildExemplarPayload: 정상 예시는 채널 몫 없이 그대로 고르고, 부정만 소유 유튜브 몫을 둔다', () => {
  // 소유 정상은 더 오래된 판정이라, 몫을 강제하지 않으면 최신순 라운드로빈에서 뽑히지 않는다(몫을 강제하면 뽑힌다).
  const mk = (id, text, channel, at = '2026-12-20T00:00:00Z') => ({ id, category: `c${id % 4}`, channel_category: channel, comment_text: text, reviewed_by: HUMAN, reviewed_at: at });
  const normals = [
    ...Array.from({ length: 12 }, (_, i) => mk(1000 + i, `협찬 정상 ${i}`, '협찬 (인플루언서)')),
    ...Array.from({ length: 5 }, (_, i) => mk(2000 + i, `소유 정상 ${i}`, OWNED_CHANNEL_CATEGORY, '2026-12-01T00:00:00Z')),
  ];
  const negatives = [
    ...Array.from({ length: 12 }, (_, i) => mk(3000 + i, `틱톡 부정 ${i}`, '바이럴 (배너)')),
    ...Array.from({ length: 12 }, (_, i) => mk(4000 + i, `소유 부정 ${i}`, OWNED_CHANNEL_CATEGORY)),
  ];
  const payload = buildExemplarPayload(normals, negatives, { cap: 10, ownedNegativeShare: 0.8 });
  assert.equal(payload.negative.filter((text) => text.startsWith('소유')).length, 8);
  // 정상 쪽은 몫을 강제하지 않는다(최신·카테고리 라운드로빈 그대로).
  assert.equal(payload.normal.filter((text) => text.startsWith('소유')).length, 0);
  assert.deepEqual(payload.normal, curate(humanLabeledRows(normals), 10));
});

test('loadGoldenTexts: 실제 골든셋 문항을 읽고, 비어 있으면 조용히 넘어가지 않고 실패한다', () => {
  const texts = loadGoldenTexts();
  assert.ok(texts.length >= 60, `golden texts ${texts.length}`);
  const dir = mkdtempSync(join(tmpdir(), 'golden-'));
  const empty = join(dir, 'golden.json');
  writeFileSync(empty, JSON.stringify({ cases: [] }));
  assert.throws(() => loadGoldenTexts(pathToFileURL(empty)), /골든셋이 비어/);
});

test('계약: 운영 예시 파일에는 골든셋 문항이 없다(평가셋 누수 방지 — 있으면 owned-policy-eval이 외운 답을 잰다)', () => {
  const raw = JSON.parse(readFileSync(new URL('../src/classifier-exemplars.json', import.meta.url), 'utf8'));
  const golden = loadGoldenTexts().map((text) => text.normalize('NFC').replace(/\s+/g, ' ').trim().toLowerCase());
  for (const text of [...raw.normal, ...raw.negative]) assert.equal(overlapsAny(text, golden), false, text);
});
