// 12-21 사용자 결정("사람이 보고 판단하게 해"): 광고 댓글에서 다른 브랜드 이름만 나오는 댓글은
// 봇이 숨기지 않고 담당자 카드로만 남긴다. 다른 브랜드를 들어 깎아내리는 댓글은 예전처럼 봇이 숨긴다.
import test from 'node:test';
import assert from 'node:assert/strict';
import { OTHER_BRAND_MENTION_CATEGORY, isHumanReviewOnlyCategory } from '../src/human-review-category.js';
import { classifyCommentsLLM } from '../src/llm.js';
import { classifyCommentsHybrid } from '../src/hybrid-classify.js';
import { loadActionableAwarenessAlerts } from '../src/awareness-auto-hide.js';
import { groupAlertsByOwner } from '../src/youtube-owner-moderation.js';
import { buildAlertBlocks } from '../src/slack.js';
import { isNegativeAlertForOffenderReport } from '../src/youtube-repeat-offender-report.js';
import { withoutUndecidedHumanReview } from '../src/tiktok-bulk-hide.js';

function capturePrompts() {
  const prompts = [];
  const fetchImpl = async (url, init) => {
    prompts.push(JSON.parse(init.body).messages[0].content);
    return { ok: true, json: async () => ({ content: [{ text: '[]' }] }) };
  };
  return { prompts, fetchImpl };
}

test('분류 이름은 띄어쓰기와 무관하게 알아본다', () => {
  assert.equal(OTHER_BRAND_MENTION_CATEGORY, '타 브랜드 언급');
  assert.equal(isHumanReviewOnlyCategory('타 브랜드 언급'), true);
  assert.equal(isHumanReviewOnlyCategory('타브랜드언급'), true);
  assert.equal(isHumanReviewOnlyCategory('경쟁품 비교'), false);
  assert.equal(isHumanReviewOnlyCategory(null), false);
});

test('인지광고 프롬프트에만 타 브랜드 언급 규칙·분류가 붙고, 다른 지면 프롬프트는 그대로다', async () => {
  const { prompts, fetchImpl } = capturePrompts();
  await classifyCommentsLLM([{ text: '올때 메로나', awarenessAdScope: true }], { anthropicKey: 'k' }, fetchImpl);
  await classifyCommentsLLM([{ text: '메로나도 맛있죠' }], { anthropicKey: 'k' }, fetchImpl);
  await classifyCommentsLLM([{ text: '메로나도 맛있죠', ownedChannelBrandHostilityScope: true }], { anthropicKey: 'k' }, fetchImpl);
  const [ad, satellite, owned] = prompts;
  assert.match(ad, /숨길지 담당자가 직접 정합니다\. alert=true, category는 '타 브랜드 언급'/);
  assert.match(ad, /'타 브랜드 언급'이 아니라 '경쟁품 비교' 부정입니다/);
  assert.match(ad, /판매처 이름[^\n]*'타 브랜드 언급'이 아닙니다/);
  assert.match(ad, /"category":"[^"]*\|경쟁품 비교\|[^"]*\|타 브랜드 언급\|정상"/);
  for (const prompt of [satellite, owned]) {
    assert.doesNotMatch(prompt, /타 브랜드 언급/);
    assert.match(prompt, /"category":"제품 불만\|광고\/바이럴 의심\|성분\/진위 의혹\|경쟁품 비교\|판매방식 불만\|욕설\/비속어\|브랜드 적대\/조롱\|정상"/);
  }
});

test('모델이 alert=false로 답해도 타 브랜드 언급 분류면 사람 판단 카드로 읽는다', async () => {
  const fetchImpl = async () => ({
    ok: true,
    json: async () => ({ content: [{ text: '[{"i":0,"alert":false,"category":"타 브랜드 언급","reason":"메로나 언급"}]' }] }),
  });
  const [risk] = await classifyCommentsLLM([{ text: '올때 메로나', awarenessAdScope: true }], { anthropicKey: 'k' }, fetchImpl);
  assert.equal(risk.alert, true);
  assert.equal(risk.category, '타 브랜드 언급');
});

test('광고 댓글의 타 브랜드 언급은 알림(사람 판단)이고, 광고가 아니면 예전처럼 정상이다', async () => {
  const llm = async (items) => items.map(() => ({ alert: true, category: '타브랜드 언급', reason: '메로나 언급', priority: 'high' }));
  const [[adRisk]] = [await classifyCommentsHybrid(
    [{ text: '올때 메로나' }],
    { brandName: '라라스윗', source: 'youtube_ads', ownedChannelBrandHostilityScope: true, awarenessAdScope: true },
    { anthropicKey: 'key' },
    llm,
  )];
  assert.equal(adRisk.alert, true);
  assert.equal(adRisk.category, '타 브랜드 언급');
  assert.equal(adRisk.priority, 'normal');
  assert.equal(adRisk.humanReviewOnly, true);

  const [satelliteRisk] = await classifyCommentsHybrid(
    [{ text: '라라스윗 말고 메로나도 맛있죠' }],
    { brandName: '라라스윗', fullContextReview: true },
    { anthropicKey: 'key' },
    llm,
  );
  assert.equal(satelliteRisk.alert, false);
  assert.equal(satelliteRisk.otherBrandOutsideAdsGuard, true);
});

test('메타·틱톡 상시 자동 숨김은 미결 타 브랜드 언급을 건너뛰고, 사람이 숨김을 고른 것은 백로그 정리에서 숨긴다', async () => {
  const rows = [
    { id: 1, comment_id: 'putdown', category: '경쟁품 비교', review_decision: null },
    { id: 2, comment_id: 'mention', category: '타 브랜드 언급', review_decision: null },
    { id: 3, comment_id: 'mention-hide', category: '타 브랜드 언급', review_decision: 'hide', reviewed_by: 'U1' },
    { id: 4, comment_id: 'mention-ignore', category: '타 브랜드 언급', review_decision: 'ignore', reviewed_by: 'U2' },
  ];
  const requested = [];
  const fetchImpl = async (input) => {
    requested.push(String(input));
    return { ok: true, status: 200, json: async () => rows };
  };
  const CFG = { supabaseUrl: 'https://db.example', supabaseKey: 'k' };
  assert.deepEqual((await loadActionableAwarenessAlerts(CFG, 'meta_ads', fetchImpl)).map((r) => r.comment_id), ['putdown']);
  assert.deepEqual(
    (await loadActionableAwarenessAlerts(CFG, 'tiktok_ads', fetchImpl, { includeHumanDecisions: true })).map((r) => r.comment_id),
    ['putdown', 'mention-hide'],
  );
  assert.match(requested[0], /select=[^&]*category/);
});

test('유튜브 광고 자동 숨김은 미결 타 브랜드 언급을 사람 판단 대기로 남기고, [숨김] 클릭은 숨긴다', () => {
  const owners = new Map([['videoA1', 'ownerA']]);
  const automatic = groupAlertsByOwner([
    { post_url: 'https://youtube.com/watch?v=videoA1', comment_id: 'putdown', category: '경쟁품 비교' },
    { post_url: 'https://youtube.com/watch?v=videoA1', comment_id: 'mention', category: '타 브랜드 언급' },
    { post_url: 'https://youtube.com/watch?v=videoA1', comment_id: 'mention-hide', category: '타 브랜드 언급', review_decision: 'hide', reviewed_by: 'U1' },
    { post_url: 'https://youtube.com/watch?v=videoA1', comment_id: 'mention-ignore', category: '타 브랜드 언급', review_decision: 'ignore', reviewed_by: 'U2' },
  ], owners, { autoHideAllNegatives: true });
  assert.deepEqual(automatic.groups.get('ownerA').map((row) => row.comment_id), ['putdown', 'mention-hide']);
  assert.equal(automatic.awaitingHumanReview, 1);
  assert.equal(automatic.skippedHumanDecision, 1);

  const single = groupAlertsByOwner([
    { post_url: 'https://youtube.com/watch?v=videoA1', comment_id: 'mention-hide', category: '타 브랜드 언급', review_decision: 'hide', reviewed_by: 'U1' },
  ], owners, { singleAlert: true });
  assert.deepEqual(single.groups.get('ownerA').map((row) => row.comment_id), ['mention-hide']);
});

test('Slack 카드는 사람 판단 필요로 표시하고 [숨김]·[무시] 버튼을 그대로 둔다', () => {
  const target = { row: 1, url: 'https://youtube.com/watch?v=videoA1', source: 'youtube_ads', channelCategory: '인지 광고' };
  const review = buildAlertBlocks(target, { id: 'c1', platform: 'youtube', text: '올때 메로나', risk: { category: '타 브랜드 언급', reason: '메로나 언급' } });
  const text = JSON.stringify(review);
  assert.match(review[0].text.text, /^👀 사람 판단 필요/);
  assert.match(text, /사람 판단 대기 👀/);
  assert.match(text, /봇이 숨기지 않았어요/);
  const actions = review.find((block) => block.type === 'actions').elements.map((el) => el.action_id);
  assert.deepEqual(actions, ['hide', 'ignore']);

  const normal = buildAlertBlocks(target, { id: 'c2', platform: 'youtube', text: '이거 살 바엔 메로나', risk: { category: '경쟁품 비교', reason: '깎아내림' } });
  assert.match(normal[0].text.text, /^🚨 부정댓글 감지/);
  assert.doesNotMatch(JSON.stringify(normal), /사람 판단/);
});

test('상습 악플러 집계는 사람이 숨기기로 정한 타 브랜드 언급만 센다', () => {
  assert.equal(isNegativeAlertForOffenderReport({ category: '타 브랜드 언급', review_decision: null }), false);
  assert.equal(isNegativeAlertForOffenderReport({ category: '타 브랜드 언급', review_decision: 'hold' }), false);
  assert.equal(isNegativeAlertForOffenderReport({ category: '타 브랜드 언급', review_decision: 'ignore' }), false);
  for (const decision of ['hide', 'hidden', 'complete']) {
    assert.equal(isNegativeAlertForOffenderReport({ category: '타 브랜드 언급', review_decision: decision }), true);
  }
  assert.equal(isNegativeAlertForOffenderReport({ category: '경쟁품 비교', review_decision: null }), true);
});

test('틱톡 일괄 숨김 도구도 미결 타 브랜드 언급은 건드리지 않는다', () => {
  const rows = withoutUndecidedHumanReview([
    { id: 1, category: '경쟁품 비교', review_decision: null },
    { id: 2, category: '타 브랜드 언급', review_decision: null },
    { id: 3, category: '타 브랜드 언급', review_decision: 'hide' },
  ]);
  assert.deepEqual(rows.map((row) => row.id), [1, 3]);
});
