import test from 'node:test';
import assert from 'node:assert/strict';
import { runPublicAudit, judgingBacklog, auditAlertRow, productFromAdCreative, PUBLIC_AUDIT_ACTOR } from '../src/youtube-owner-public-audit.js';
import { commentFingerprint } from '../src/dedup.js';
import { actionDefinitions } from '../src/slack.js';

const CH = 'UCxfjcCvRPOPzo6PeAttO4Dg';
// Google Ads 조회 없이(광고 소재 없음) 제목 추론만 검증하는 기본 옵션.
const NO_ADS = { loadAdCreatives: async () => new Map() };

function world({ alerted = [], llm = 'ok', titleInState = true, fetchedTitle = '[26.10]새우깡제친_main_261029_제과_김하영', botApproved = [], ledgerFails = false, hiddenIds = [], noticed = [] } = {}) {
  const calls = { cards: [], rows: [], hides: 0, videoLookups: 0, ledgerWrites: [] };
  const json = (body, ok = true, status = 200) => ({ ok, status, json: async () => body, text: async () => JSON.stringify(body) });
  const threads = [
    { snippet: { videoId: 'v1', totalReplyCount: 1, topLevelComment: { id: 'bad', snippet: { textOriginal: '싸가지가 읍네', authorChannelId: { value: 'UCx' }, authorDisplayName: '@a' } } },
      replies: { comments: [{ id: 'bad.r', snippet: { textOriginal: '맛있겠다', authorChannelId: { value: 'UCy' } } }] } },
    { snippet: { videoId: 'v1', totalReplyCount: 0, topLevelComment: { id: 'owner', snippet: { textOriginal: '고정 댓글', authorChannelId: { value: CH } } } } },
    { snippet: { videoId: 'v1', totalReplyCount: 0, topLevelComment: { id: 'decided', snippet: { textOriginal: '광고 지겹다', authorChannelId: { value: 'UCz' } } } } },
  ];
  const target = { platform: 'youtube', postKey: 'yt:v1', url: 'https://www.youtube.com/watch?v=v1' };
  const alertedFps = new Set(alerted.map((id) => commentFingerprint(target, { id, platform: 'youtube' })));
  const fetchImpl = async (url, init = {}) => {
    const u = String(url);
    if (u.includes('youtube_owner_video_state')) return json(titleInState ? [{ video_id: 'v1', video_title: '멜론 쫀득바' }] : []);
    if (u.includes('/videos?')) { calls.videoLookups += 1; return json({ items: [{ id: 'v1', snippet: { title: fetchedTitle } }] }); }
    if (u.includes('meta_tokens')) return json([{ kind: `youtube_owner:${CH}`, token: 'rt' }]);
    if (u.includes('oauth2.googleapis.com')) return json({ access_token: 'at' });
    if (u.includes('/channels') && u.includes('mine=true')) return json({ items: [{ id: CH }] });
    if (u.includes('/channels')) return json({ items: [{ snippet: { title: '먹짱언니_mukzzang unnie' } }] });
    if (u.includes('/commentThreads')) return json({ items: threads });
    if (u.includes('negative_comment_alerts') && u.includes('hidden_confirmed=eq.true')) {
      const ids = decodeURIComponent(u).match(/comment_id=in\.\((.*)\)/)?.[1].split(',').map((v) => v.replace(/"/g, '')) || [];
      return json(ids.filter((id) => hiddenIds.includes(id)).map((comment_id) => ({ comment_id, comment_text: '숨겼던 댓글' })));
    }
    if (u.includes('negative_comment_alerts') && init.method === 'POST') { calls.rows.push(JSON.parse(init.body)); return json(null); }
    if (u.includes('negative_comment_alerts')) {
      const fps = decodeURIComponent(u).match(/in\.\((.*)\)/)?.[1].split(',').map((v) => v.replace(/"/g, '')) || [];
      return json(fps.filter((fp) => alertedFps.has(fp)).map((fingerprint) => ({ fingerprint })));
    }
    if (u.includes('alert_threads')) return json([{ slack_ts: '111.222' }]);
    if (u.includes('chat.postMessage')) { calls.cards.push(JSON.parse(init.body)); return json({ ok: true, ts: '333.444' }); }
    if (u.includes('reactions.remove')) return json({ ok: true });
    if (u.includes('setModerationStatus')) { calls.hides += 1; return json({}); }
    if (u.includes('cost_usage_ledger') && init.method === 'POST') { calls.ledgerWrites.push(JSON.parse(init.body)); return json(null); }
    if (u.includes('cost_usage_ledger') && decodeURIComponent(u).includes('republished-notice:')) {
      return json(noticed.map((id) => ({ run_key: `republished-notice:${id}` })));
    }
    if (u.includes('cost_usage_ledger') && decodeURIComponent(u).includes('held-review:')) {
      return ledgerFails ? json({}, false, 500) : json(botApproved.map((id) => ({ run_key: `held-review:${id}` })));
    }
    throw new Error(`unexpected ${u}`);
  };
  // 약한 모델이 '싸가지'만 부정, 강한 모델도 동의(게이트 통과) — 나머지는 정상.
  const classifier = async (items) => (llm === 'fail' ? null : items.map((item) => (item.text.includes('싸가지')
    ? { alert: true, category: '브랜드 적대/조롱', reason: '출연자 비하', priority: 'high' }
    : { alert: false, category: '정상', reason: '', priority: 'normal' })));
  return { fetchImpl, calls, classifier };
}

const BASE = {
  youtubeOwnerChannels: [{ name: '먹짱언니', channelId: CH, channelCategory: '소유 YouTube' }],
  googleAdsClientId: 'c', googleAdsClientSecret: 's', youtubeApiBase: 'https://yt.test/youtube/v3',
  supabaseUrl: 'https://db.test', supabaseKey: 'svc', slackBotToken: 'xb', slackChannelId: 'C1', slackAssignees: {},
  managedChannelCategories: ['소유 youtube', '위성채널'], youtubeOwnerDefaultProductName: 'JD',
  publicAuditDryRun: false, publicAuditMaxCards: 30, publicAuditMaxPages: 5, publicAuditMaxReplyPages: 2,
  geminiKey: 'k', ownedBrandEscalationModel: 'gemini-3.5-flash-lite', slackPostMinIntervalMs: 0,
};

test('재감사: 부정은 카드+hold 행으로 올리고 이 잡이 직접 숨기지 않는다(정밀 판정 부정은 바로 숨김 대상 표시), 채널 본인·이미 판정된 댓글 제외', async () => {
  const { fetchImpl, calls, classifier } = world({ alerted: ['decided'] });
  const summary = await runPublicAudit(BASE, fetchImpl, Date.parse('2026-10-30T02:00:00Z'), classifier, NO_ADS);
  assert.equal(summary.flagged, 1);
  assert.equal(summary.cardsPosted, 1);
  assert.equal(calls.rows.length, 1);
  assert.equal(calls.rows[0].comment_id, 'bad');
  assert.equal(summary.publicComments, 3, '본인 고정댓글 제외(최상위2+답글1)');
  assert.equal(summary.alreadyJudged, 1);
  assert.equal(calls.hides, 0, '재감사는 숨김 API를 부르지 않는다');
  assert.equal(calls.cards.length, summary.cardsPosted);
  for (const row of calls.rows) {
    assert.equal(row.review_decision, 'hold');
    assert.equal(row.reviewed_by, 'owner-public-audit-strong', '정밀 판정까지 부정 → 다음 숨김 회차 대상');
  }
  assert.equal(summary.autoHideQueued, 1);
  assert.match(JSON.stringify(calls.cards[0]), /봇이 곧 자동으로 숨깁니다/);
  assert.ok(calls.cards.every((card) => card.thread_ts === '111.222'), '최상위 단독 카드 금지');
});

test('재감사 카드는 소유 YouTube에도 [숨김] 버튼이 붙는다', () => {
  const defs = actionDefinitions({ platform: 'youtube', channelCategory: '소유 YouTube' }, BASE.managedChannelCategories);
  assert.ok(defs.some(([, action]) => action === 'hide'));
});

test('dry-run은 카드·행을 만들지 않는다', async () => {
  const { fetchImpl, calls, classifier } = world();
  const summary = await runPublicAudit({ ...BASE, publicAuditDryRun: true }, fetchImpl, Date.parse('2026-10-30T02:00:00Z'), classifier, NO_ADS);
  assert.equal(summary.flagged, 2, '싸가지(LLM) + 광고 지겹다(하드넷)');
  assert.deepEqual([calls.cards.length, calls.rows.length, calls.hides], [0, 0, 0]);
});

test('알림행 형식: hold·재감사 행위자·작성자 정보', () => {
  const row = auditAlertRow({ slackChannelId: 'C1' }, { url: 'u', productName: 'JD', channelCategory: '소유 YouTube', channelName: 'n' },
    { id: 'c1', text: 't', authorChannelId: 'UCa', authorDisplayName: '@a', risk: { category: 'x', reason: 'r' } }, 'fp', '1.2', 'h', '2026-10-30T00:00:00Z');
  assert.equal(row.review_decision, 'hold');
  assert.equal(row.source, null);
  assert.equal(row.author_channel_id, 'UCa');
});

test('판정 실패(LLM null)면 LLM 판정분은 카드 없이 보류로 남기고, 결정적 하드넷 표현만 카드로 올린다', async () => {
  const { fetchImpl, calls, classifier } = world({ llm: 'fail' });
  const summary = await runPublicAudit(BASE, fetchImpl, Date.parse('2026-10-30T02:00:00Z'), classifier, NO_ADS);
  assert.deepEqual(calls.rows.map((r) => r.comment_id), ['decided']);
  assert.equal(calls.hides, 0);
  assert.ok(summary.deferred > 0);
  assert.ok(summary.errors.length > 0);
});

test('내부 Gemini 안전예산만 찬 재감사는 실패 경고를 누적하지 않고 다음 회차에 다시 판정한다', async () => {
  const base = world();
  const budgetClassifier = async (_items, _config, _unused, stats) => {
    Object.assign(stats, {
      failedAttempts: 1,
      transientFailures: 1,
      persistentFailures: 0,
      lastFailureCode: 'daily_budget',
    });
    return null;
  };
  const summary = await runPublicAudit(BASE, base.fetchImpl, Date.parse('2026-10-30T02:00:00Z'), budgetClassifier, NO_ADS);
  assert.ok(summary.deferred > 0);
  assert.equal(summary.budgetDeferred, summary.deferred);
  assert.equal(summary.retryDeferred, summary.deferred);
  assert.equal(summary.deferredReason, 'daily_budget');
  assert.equal(summary.errors.some((e) => e.includes('판정 보류')), false);
  assert.deepEqual(base.calls.rows.map((r) => r.comment_id), ['decided'], '하드 부정만 처리하고 문맥 보류분은 다음 회차에 재판정');
});

test('상태표에 제목이 없는 영상은 videos.list로 제목을 채워 상품(제과)을 맞게 라우팅한다', async () => {
  const { fetchImpl, calls, classifier } = world({ titleInState: false, alerted: ['decided'] });
  await runPublicAudit(BASE, fetchImpl, Date.parse('2026-10-30T02:00:00Z'), classifier, NO_ADS);
  assert.equal(calls.videoLookups, 1);
  assert.equal(calls.rows[0].product_name, '제과');
});

test('광고 영상은 제목보다 Google Ads 소재·캠페인명 상품이 우선한다(제목엔 상품 없는 카라멜 영상 → P팝)', async () => {
  const { fetchImpl, calls, classifier } = world({ alerted: ['decided'] });
  const ads = { loadAdCreatives: async () => new Map([['v1', { adNames: [''], campaignNames: ['[26.10]인지_P팝_유튜브'] }]]) };
  const summary = await runPublicAudit(BASE, fetchImpl, Date.parse('2026-10-30T02:00:00Z'), classifier, ads);
  assert.equal(calls.rows[0].product_name, 'P팝');
  assert.deepEqual(summary.productSources, { override: 0, ad: 1, title: 0, fallback: 0 });
  assert.deepEqual(Object.keys(summary.flaggedByProduct), ['파인트|인지 광고(담당자없음)'], '파인트 스레드로(테스트는 담당자 맵 비움)');
});

test('Ads 조회 설정이 없으면 조용히 제목 추정하지 않고 errors에 남긴다', async () => {
  const { fetchImpl, classifier } = world({ alerted: ['decided'] });
  const summary = await runPublicAudit({ ...BASE, googleAdsLookup: null }, fetchImpl, Date.parse('2026-10-30T02:00:00Z'), classifier);
  assert.ok(summary.errors.some((e) => e.includes('Google Ads 조회 설정 없음')));
  assert.equal(summary.productSources.title, 1, '제목(멜론 쫀득바)으로 추정');
});

test('상품 미확인 제목은 fallback으로 집계된다(조용한 JD 배정을 숫자로 드러냄)', async () => {
  const { fetchImpl, classifier } = world({ titleInState: false, alerted: ['decided'], fetchedTitle: '카라멜 1톤 태워먹은 전설의 직원' });
  const summary = await runPublicAudit(BASE, fetchImpl, Date.parse('2026-10-30T02:00:00Z'), classifier, NO_ADS);
  assert.equal(summary.productSources.fallback, 1);
});

test('productFromAdCreative: 코드 우선, 제과·파인트 단어, 상품이 섞이면 확정하지 않는다', () => {
  assert.equal(productFromAdCreative({ adNames: ['[26.07]F_V_JD멜_숏츠_260731_빙과_정요한'] }), 'JD멜');
  assert.equal(productFromAdCreative({ campaignNames: ['인지_P팝_유튜브'] }), 'P팝');
  assert.equal(productFromAdCreative({ campaignNames: ['[26.10]제과_인지_CU1위'] }), '제과');
  assert.equal(productFromAdCreative({ adNames: ['JD복_파인트_제과_콜라보'] }), 'JD복', 'JD복 코드는 다른 상품 단어에 밀리지 않는다');
  assert.equal(productFromAdCreative({ campaignNames: ['인지_P팝', '[26.10]제과_인지'] }), '', '서로 다른 상품 → 추측 금지');
  assert.equal(productFromAdCreative({ campaignNames: ['빙과_인지_CU1위'] }), '');
  assert.equal(productFromAdCreative(undefined), '');
});

test('재감사 미처리(hold) 카드 중 아직 공개 중인 댓글 수를 센다(남은 부정댓글 확인용)', async () => {
  const base = world({ alerted: ['decided'] });
  const fetchImpl = async (url, init = {}) => {
    if (String(url).includes('reviewed_by=in.(owner-public-audit,owner-public-audit-strong)')) {
      return { ok: true, status: 200, json: async () => [{ comment_id: 'decided' }, { comment_id: 'gone-already-hidden' }] };
    }
    return base.fetchImpl(url, init);
  };
  const summary = await runPublicAudit({ ...BASE, publicAuditDryRun: true }, fetchImpl, Date.parse('2026-10-30T02:00:00Z'), base.classifier, NO_ADS);
  assert.equal(summary.openAuditCards, 2);
  assert.equal(summary.openAuditCardsStillPublic, 1, '공개 목록에 있는 decided만');
});

test('재감사는 escalation 공유 예산(200)의 60%까지만 쓴다 — 실시간 정밀판정 몫 보존(11-05 136→190)', async () => {
  const { publicAuditClassifyConfig, loadPublicAuditConfig } = await import('../src/youtube-owner-public-audit.js');
  const base = loadPublicAuditConfig({ SUPABASE_URL: 'https://db.test', SUPABASE_SERVICE_ROLE_KEY: 'db', SLACK_BOT_TOKEN: 'slack', GOOGLE_ADS_CLIENT_ID: 'client', GOOGLE_ADS_CLIENT_SECRET: 'secret' });
  assert.equal(base.publicAuditEscalationBudgetPercent, 60);
  const cfg = publicAuditClassifyConfig(base);
  assert.equal(cfg.geminiEscalationRollingRequestBudget, 120);
  assert.equal(cfg.classificationCacheReadOnly, true);
  assert.equal(publicAuditClassifyConfig({ ...base, publicAuditEscalationBudgetPercent: 50, geminiEscalationRollingRequestBudget: 300 }).geminiEscalationRollingRequestBudget, 150);
});

// 11-18 재발방지: 승인 봇이 공개했던 댓글은 API로 다시 숨겨지지 않는다 → 처음부터 사람(상품 담당) 판단으로.
test('재감사: 승인 봇이 공개했던 댓글은 manual_required로 적재하고 카드에 삭제 판단 안내를 단다(24시간 자동숨김 대상 아님)', async () => {
  const { fetchImpl, calls, classifier } = world({ alerted: ['decided'], botApproved: ['bad'] });
  const summary = await runPublicAudit(BASE, fetchImpl, Date.parse('2026-10-30T02:00:00Z'), classifier, NO_ADS);
  assert.equal(summary.botPublishedFlagged, 1);
  assert.equal(calls.rows[0].review_decision, 'manual_required');
  assert.equal(calls.rows[0].reviewed_by, PUBLIC_AUDIT_ACTOR);
  assert.match(JSON.stringify(calls.cards[0]), /봇이 숨길 수 없음/);
  assert.equal(calls.cards[0].thread_ts, '111.222', '상품 스레드(담당자 카드)');
  assert.equal(calls.hides, 0);
});

test('재감사: 승인 봇 원장 조회가 실패하면 카드는 막지 않고 기존 hold로 둔다', async () => {
  const { fetchImpl, calls, classifier } = world({ alerted: ['decided'], ledgerFails: true });
  const summary = await runPublicAudit(BASE, fetchImpl, Date.parse('2026-10-30T02:00:00Z'), classifier, NO_ADS);
  assert.equal(summary.cardsPosted, 1);
  assert.equal(calls.rows[0].review_decision, 'hold');
  assert.equal(calls.rows[0].reviewed_by, PUBLIC_AUDIT_ACTOR, '봇이 공개했는지 모르면 바로 숨기지 않는다');
  assert.ok(summary.errors.some((e) => e.includes('승인 봇 공개 여부 확인 실패')));
});

// 12-17: 예산 보류를 '예상된 보류'로 바꾸면서, 보류가 하루 넘게 이어지는 판정 밀림은 따로 센다(조용한 누락 방지).
test('public audit workflow tracks a judging backlog when budget deferrals keep repeating', async () => {
  const { readFileSync } = await import('node:fs');
  const workflow = readFileSync(new URL('../.github/workflows/youtube-owner-public-audit.yml', import.meta.url), 'utf8');
  const source = readFileSync(new URL('../src/youtube-owner-public-audit.js', import.meta.url), 'utf8');
  assert.match(source, /judging_backlog=\$\{Number\(summary\.judgingBacklog \|\| 0\)\}/);
  const step = workflow.split('- name: Record judging backlog')[1]?.split('- name: ')[0] || '';
  assert.ok(step, 'backlog step exists');
  assert.match(step, /steps\.audit\.outputs\.judging_backlog == '0' && 'success' \|\| 'failure'/);
  assert.match(step, /AUXILIARY_HEALTH_KEY: youtube_owner_public_audit_backlog/);
  assert.match(step, /AUXILIARY_FAILURE_THRESHOLD: '4'/);
  assert.match(step, /run: node src\/record-auxiliary-outcome\.js/);
});

// 12-18: 먹는김에 옛 댓글 대량 공개. 봇이 숨겼던 댓글이 다시 공개되면 '이미 판정'으로 건너뛰지 말고 드러낸다.
test('봇이 숨겼던 댓글이 다시 공개되면 담당 스레드에 링크로 한 번만 알리고 실행 실패로 세지 않는다', async () => {
  const t = Date.parse('2026-10-30T02:00:00Z');
  const first = world({ alerted: ['decided'], hiddenIds: ['decided'] });
  const summary = await runPublicAudit(BASE, first.fetchImpl, t, first.classifier, NO_ADS);
  assert.equal(summary.hiddenRepublished, 1);
  assert.equal(summary.hiddenRepublishedNotified, 1);
  assert.ok(!summary.errors.some((e) => /다시 공개됨/.test(e)), '알림이 나갔으면 실패로 세지 않는다');
  const notice = first.calls.cards.find((c) => /봇이 숨겼던 댓글 1개가 다시 공개됨/.test(c.text || ''));
  assert.ok(notice, '재공개 알림 게시');
  assert.equal(notice.thread_ts, '111.222', '최상위 단독 게시 금지');
  assert.match(notice.text, /watch\?v=v1&lc=decided/);
  assert.ok(first.calls.ledgerWrites.flat().some((r) => r.run_key === 'republished-notice:decided'), '한 번 알린 기록');
  const again = world({ alerted: ['decided'], hiddenIds: ['decided'], noticed: ['decided'] });
  const second = await runPublicAudit(BASE, again.fetchImpl, t, again.classifier, NO_ADS);
  assert.equal(second.hiddenRepublished, 1);
  assert.equal(second.hiddenRepublishedNotified, 0, '이미 알린 댓글은 다시 알리지 않는다');
  assert.ok(!again.calls.cards.some((c) => /다시 공개됨/.test(c.text || '')));
  const clean = world({ alerted: ['decided'] });
  const none = await runPublicAudit(BASE, clean.fetchImpl, t, clean.classifier, NO_ADS);
  assert.equal(none.hiddenRepublished, 0);
  const dry = world({ alerted: ['decided'], hiddenIds: ['decided'] });
  const drySummary = await runPublicAudit({ ...BASE, publicAuditDryRun: true }, dry.fetchImpl, t, dry.classifier, NO_ADS);
  assert.equal(drySummary.hiddenRepublishedNotified, 0);
  assert.equal(dry.calls.cards.length, 0, 'dry-run은 게시하지 않는다');
});

test('재감사 효율화(12-21): 같은 정책이면 판정을 다시 하지 않는다 — 1차만 끝난 댓글은 다음 회차에 승격만, 승격까지 끝나면 건너뜀', async () => {
  const cache = new Map();
  const wrap = (fetchImpl) => async (url, init = {}) => {
    const u = decodeURIComponent(String(url));
    if (!u.includes('comment_classification_cache')) return fetchImpl(url, init);
    if (init.method === 'POST') {
      for (const row of JSON.parse(init.body)) cache.set(`${row.fingerprint}|${row.classifier_hash}`, row);
      return { ok: true, status: 201, json: async () => null, text: async () => '' };
    }
    const fps = u.match(/fingerprint=in\.\((.*)\)/)?.[1].split(',').map((v) => v.replace(/"/g, '')) || [];
    const hash = u.match(/classifier_hash=eq\.([^&]*)/)?.[1];
    const rows = [...cache.values()].filter((r) => fps.includes(r.fingerprint) && (!hash || r.classifier_hash === hash));
    return { ok: true, status: 200, json: async () => rows, text: async () => '' };
  };
  const calls = [];
  const makeClassifier = (escalationOk) => async (items, cfg) => {
    const strong = cfg.geminiQuotaClass === 'escalation';
    calls.push({ strong, n: items.length });
    if (strong && !escalationOk) return null;
    return items.map(() => ({ alert: false, category: '정상', reason: '', priority: 'normal' }));
  };
  const t = Date.parse('2026-12-21T02:00:00Z');

  const r1 = world();
  const s1 = await runPublicAudit(BASE, wrap(r1.fetchImpl), t, makeClassifier(false), NO_ADS);
  assert.ok(calls.some((c) => !c.strong), '1회차는 1차 판정');
  assert.equal(s1.auditCached, 0);
  assert.ok(s1.auditVerdictsStored > 0, '1차 결과를 남긴다');

  // 카드가 올라간 댓글은 알림행이 생겨 다음 회차엔 '이미 판정'으로 빠진다(실운영과 같게).
  const carded = r1.calls.rows.flat().map((row) => row.comment_id).filter(Boolean);
  assert.ok(carded.length > 0);
  calls.length = 0;
  const r2 = world({ alerted: carded });
  const s2 = await runPublicAudit(BASE, wrap(r2.fetchImpl), t, makeClassifier(true), NO_ADS);
  assert.equal(calls.filter((c) => !c.strong).length, 0, '2회차는 1차 LLM을 다시 부르지 않는다');
  assert.ok(calls.some((c) => c.strong), '2회차는 승격만 한다');
  assert.ok(s2.auditPresetReused > 0);

  calls.length = 0;
  const r3 = world({ alerted: carded });
  const s3 = await runPublicAudit(BASE, wrap(r3.fetchImpl), t, makeClassifier(true), NO_ADS);
  assert.equal(calls.length, 0, '3회차는 판정 호출 없음');
  assert.ok(s3.auditCached > 0);
  assert.equal(s3.reviewed, 0);

  // 드라이런은 기록을 남기지 않는다.
  const before = cache.size;
  cache.clear();
  const d = world();
  await runPublicAudit({ ...BASE, publicAuditDryRun: true }, wrap(d.fetchImpl), t, makeClassifier(false), NO_ADS);
  assert.equal(cache.size, 0);
  assert.ok(before > 0);
});

test('재발방지(12-21): 판정 기록 저장·읽기 실패는 조용히 넘어가지 않고 실행 실패(errors)로 드러난다', async () => {
  const classifier = async (items) => items.map(() => ({ alert: false, category: '정상', reason: '', priority: 'normal' }));
  const t = Date.parse('2026-12-21T02:00:00Z');
  const failing = (fetchImpl) => async (url, init = {}) => {
    if (String(url).includes('comment_classification_cache')) return { ok: false, status: 500, json: async () => ({}), text: async () => 'boom' };
    return fetchImpl(url, init);
  };
  const w = world();
  const summary = await runPublicAudit(BASE, failing(w.fetchImpl), t, classifier, NO_ADS);
  assert.ok(summary.errors.some((e) => e.includes('재감사 판정 기록 읽기 실패')), summary.errors.join(' | '));
  assert.ok(summary.errors.some((e) => e.includes('재감사 판정 저장 실패')), summary.errors.join(' | '));
});

test('재발방지(12-21): 정책(분류기 해시)이 바뀌면 옛 판정은 회차당 상한만큼만 1차로 다시 보고, 1차도 정상이면 다시 승격하지 않는다', async () => {
  const cache = new Map();
  const wrap = (fetchImpl) => async (url, init = {}) => {
    const u = decodeURIComponent(String(url));
    if (!u.includes('comment_classification_cache')) return fetchImpl(url, init);
    if (init.method === 'POST') {
      for (const row of JSON.parse(init.body)) cache.set(`${row.fingerprint}|${row.classifier_hash}`, { ...row, created_at: new Date().toISOString() });
      return { ok: true, status: 201, json: async () => null, text: async () => '' };
    }
    const fps = u.match(/fingerprint=in\.\((.*)\)/)?.[1].split(',').map((v) => v.replace(/"/g, '')) || [];
    const hash = u.match(/classifier_hash=eq\.([^&]*)/)?.[1];
    const rows = [...cache.values()].filter((r) => fps.includes(r.fingerprint) && (!hash || r.classifier_hash === hash));
    return { ok: true, status: 200, json: async () => rows, text: async () => '' };
  };
  const calls = [];
  const classifier = async (items, cfg) => {
    calls.push({ strong: cfg.geminiQuotaClass === 'escalation', n: items.length });
    return items.map(() => ({ alert: false, category: '정상', reason: '', priority: 'normal' }));
  };
  const t = Date.parse('2026-12-21T02:00:00Z');
  const r1 = world();
  await runPublicAudit(BASE, wrap(r1.fetchImpl), t, classifier, NO_ADS);
  const carded = r1.calls.rows.flat().map((row) => row.comment_id).filter(Boolean);
  // 판정 기록을 '지난 정책' 것으로 바꾼다(분류기 해시 변경 흉내).
  const finals = [...cache.values()];
  cache.clear();
  for (const row of finals) cache.set(`${row.fingerprint}|old`, { ...row, classifier_hash: 'old' });
  assert.ok(finals.length >= 2);

  calls.length = 0;
  const r2 = world({ alerted: carded });
  const s2 = await runPublicAudit({ ...BASE, publicAuditStaleRecheckMax: 1 }, wrap(r2.fetchImpl), t, classifier, NO_ADS);
  assert.equal(s2.auditStaleRechecked, 1);
  assert.equal(s2.auditStaleDeferred, finals.length - 1);
  assert.equal(s2.reviewed, 1);
  assert.equal(calls.filter((c) => c.strong).length, 0, '1차도 정상이면 다시 승격하지 않음');
  assert.equal(s2.errors.length, 0, s2.errors.join(' | '));
});

test('12-21 재발방지: 회차당 판정 개수 상한 — 넘치는 댓글은 다음 회차로 미뤄 30분 제한 안에 끝내고 결과를 저장한다', async () => {
  const calls = [];
  const classifier = async (items, cfg) => { calls.push({ strong: cfg.geminiQuotaClass === 'escalation', n: items.length }); return items.map(() => ({ alert: false, category: '정상', reason: '', priority: 'normal' })); };
  const w = world();
  const summary = await runPublicAudit({ ...BASE, publicAuditMaxJudgePerRun: 1 }, w.fetchImpl, Date.parse('2026-12-21T02:00:00Z'), classifier, NO_ADS);
  assert.equal(summary.reviewed, 1);
  assert.ok(summary.auditJudgeDeferred >= 1);
  assert.equal(calls.filter((c) => !c.strong).reduce((n, c) => n + c.n, 0), 1, '1차 판정도 상한만큼만');
});

test('12-21 재발방지: 판정 마감이 지나면 새 LLM 호출을 멈추고 지금까지 결과를 저장한다 — 마감 보류는 장애로 세지 않는다', async () => {
  const calls = [];
  const classifier = async (items, cfg) => { calls.push(cfg.geminiQuotaClass === 'escalation'); return items.map(() => ({ alert: false, category: '정상', reason: '', priority: 'normal' })); };
  const w = world();
  // 마감을 이미 지난 상태로 시작(분=아주 작게) → LLM 호출 없음, 보류는 다음 회차.
  const summary = await runPublicAudit({ ...BASE, publicAuditJudgeDeadlineMinutes: 1e-9 }, w.fetchImpl, Date.parse('2026-12-21T02:00:00Z'), classifier, NO_ADS);
  assert.equal(calls.length, 0);
  assert.ok(summary.deadlineDeferred > 0);
  assert.ok(!summary.errors.some((e) => e.includes('판정 보류')), summary.errors.join(' | '));
});

// 재감사 판정 기록 테이블을 메모리로 흉내 낸다(12-22 재발방지 테스트용).
function withVerdictTable(fetchImpl, cache) {
  return async (url, init = {}) => {
    const u = decodeURIComponent(String(url));
    if (!u.includes('comment_classification_cache')) return fetchImpl(url, init);
    if (init.method === 'POST') {
      for (const row of JSON.parse(init.body)) cache.set(`${row.fingerprint}|${row.classifier_hash}`, row);
      return { ok: true, status: 201, json: async () => null, text: async () => '' };
    }
    const fps = u.match(/fingerprint=in\.\((.*)\)/)?.[1].split(',').map((v) => v.replace(/"/g, '')) || [];
    return { ok: true, status: 200, json: async () => [...cache.values()].filter((r) => fps.includes(r.fingerprint)), text: async () => '' };
  };
}

test('12-22 재발방지: 승격만 남은 댓글은 회차 상한을 먹지 않아 새 댓글이 밀려나지 않는다', async () => {
  const cache = new Map();
  const firstPass = [];
  const classifier = async (items, cfg) => {
    if (cfg.geminiQuotaClass === 'escalation') return null; // 승격 예산이 계속 없는 상황
    firstPass.push(...items.map((i) => i.id));
    return items.map(() => ({ alert: false, category: '정상', reason: '', priority: 'normal' }));
  };
  const t = Date.parse('2026-12-22T02:00:00Z');
  const config = { ...BASE, publicAuditMaxJudgePerRun: 1 };
  let last;
  for (let run = 0; run < 3; run += 1) last = await runPublicAudit(config, withVerdictTable(world().fetchImpl, cache), t, classifier, NO_ADS);
  assert.equal(new Set(firstPass).size, 3, '회차마다 새 댓글을 하나씩 본다');
  assert.equal(firstPass.length, 3, '같은 댓글을 1차로 두 번 보지 않는다');
  assert.equal(last.auditJudgeDeferred, 0);
});

test('12-22 재발방지: 1차 부정인데 승격이 밀린 댓글도 기록해 다음 회차엔 승격만 한다', async () => {
  const cache = new Map();
  const calls = [];
  const make = (strongOk) => async (items, cfg) => {
    const strong = cfg.geminiQuotaClass === 'escalation';
    calls.push({ strong, ids: items.map((i) => i.id) });
    if (strong && !strongOk) return null;
    return items.map((i) => (i.id === 'bad.r' && !strong
      ? { alert: true, category: '광고/바이럴 의심', reason: 'x', priority: 'normal' }
      : { alert: false, category: '정상', reason: '', priority: 'normal' }));
  };
  const t = Date.parse('2026-12-22T02:00:00Z');
  const s1 = await runPublicAudit(BASE, withVerdictTable(world().fetchImpl, cache), t, make(false), NO_ADS);
  assert.ok(s1.deferred >= 1, '게이트가 막을 1차 부정은 보류');
  calls.length = 0;
  await runPublicAudit(BASE, withVerdictTable(world().fetchImpl, cache), t, make(true), NO_ADS);
  assert.ok(!calls.some((c) => !c.strong && c.ids.includes('bad.r')), '1차를 다시 부르지 않는다');
  assert.ok(calls.some((c) => c.strong && c.ids.includes('bad.r')), '승격은 한다');
});

test('12-22 재발방지: 카드 상한에 밀린 확정 부정은 다음 회차에 판정 없이 바로 카드가 된다', async () => {
  const cache = new Map();
  const calls = [];
  const classifier = async (items) => { calls.push(...items.map((i) => i.id)); return items.map(() => ({ alert: true, category: '브랜드 적대/조롱', reason: 'x', priority: 'high' })); };
  const t = Date.parse('2026-12-22T02:00:00Z');
  const w1 = world();
  const s1 = await runPublicAudit({ ...BASE, publicAuditMaxCards: 1 }, withVerdictTable(w1.fetchImpl, cache), t, classifier, NO_ADS);
  assert.equal(s1.cardsPosted, 1);
  assert.ok(s1.cardsCapped >= 1);
  const carded = w1.calls.rows.flat().map((r) => r.comment_id);
  calls.length = 0;
  const w2 = world({ alerted: carded });
  const s2 = await runPublicAudit(BASE, withVerdictTable(w2.fetchImpl, cache), t, classifier, NO_ADS);
  assert.equal(calls.length, 0, '다시 판정하지 않는다');
  assert.equal(s2.auditWaitingCards, s1.cardsCapped);
  assert.equal(s2.cardsPosted, s1.cardsCapped);
  const actors = Object.fromEntries(w2.calls.rows.map((r) => [r.comment_id, r.reviewed_by]));
  assert.deepEqual(actors, { 'bad.r': 'owner-public-audit-strong', decided: PUBLIC_AUDIT_ACTOR }, '밀린 카드도 정밀 판정 여부를 잃지 않는다');
});

test('12-22 자동 숨김: 정밀 판정을 거치지 않은 부정(키워드 안전망)과 타 브랜드 언급은 바로 숨김 대상이 아니다', async () => {
  const t = Date.parse('2026-12-22T02:00:00Z');
  // 'decided'(광고 지겹다)는 LLM이 정상으로 봐도 키워드 안전망이 부정으로 올린다.
  const w1 = world({ alerted: ['bad'] });
  await runPublicAudit(BASE, w1.fetchImpl, t, w1.classifier, NO_ADS);
  assert.deepEqual(w1.calls.rows.map((r) => [r.comment_id, r.reviewed_by]), [['decided', PUBLIC_AUDIT_ACTOR]]);
  assert.match(JSON.stringify(w1.calls.cards[0]), /24시간 안에 처리하지 않으면/);
  const w2 = world({ alerted: ['decided'] });
  const brand = async (items) => items.map((i) => (i.text.includes('싸가지')
    ? { alert: true, category: '타 브랜드 언급', reason: 'x', priority: 'normal' } : { alert: false, category: '정상', reason: '', priority: 'normal' }));
  await runPublicAudit(BASE, w2.fetchImpl, t, brand, NO_ADS);
  for (const row of w2.calls.rows) assert.notEqual(row.reviewed_by, 'owner-public-audit-strong');
});

// 12-22 16:55: 구글 503 재시도로 1차가 판정 시간을 다 써 승격이 0건이 됐다.
test('12-22 재발방지: 1차가 제 몫의 시간을 다 써도 승격은 남은 시간에 돈다', async (t) => {
  const { classifyTargetsBatched } = await import('../src/hybrid-classify.js');
  const target = { platform: 'youtube', url: 'https://www.youtube.com/watch?v=v1', productName: 'JD', ownedChannelBrandHostilityScope: true };
  const comments = Array.from({ length: 400 }, (_, i) => ({ id: `c${i}`, text: `먹어봤는데 그냥 그래요 ${i}`, platform: 'youtube' }));
  const judge = async (extra) => {
    let clock = 1_000_000;
    const mock = t.mock.method(Date, 'now', () => clock);
    const stats = {};
    const calls = { first: 0, strong: 0 };
    await classifyTargetsBatched([{ target, comments }], {
      geminiKey: 'k', ownedBrandEscalationModel: 'strong', classificationCacheReadOnly: true, classifyDeadlineAt: clock + 20 * 60_000, ...extra(clock),
    }, async (items, cfg) => {
      calls[cfg.geminiQuotaClass === 'escalation' ? 'strong' : 'first'] += 1;
      clock += 5 * 60_000; // 503 재시도로 묶음마다 5분씩 걸리는 회차
      return items.map(() => ({ alert: false, category: '정상댓글', reason: '', priority: 'none' }));
    }, stats);
    mock.mock.restore();
    return { stats, calls };
  };
  const before = await judge(() => ({}));
  assert.equal(before.calls.strong, 0, '사고 재현: 따로 나누지 않으면 승격 0건');
  const after = await judge((now) => ({ classifyFirstPassDeadlineAt: now + 10 * 60_000 }));
  assert.ok(after.calls.first > 0 && after.calls.strong > 0);
  assert.ok(after.stats.ownedEscalationChecked > 0);
});

test('12-22: 재감사는 1차 판정에 남은 시간의 절반만 준다', async () => {
  const seen = [];
  const classifier = async (items, cfg) => { seen.push([cfg.classifyFirstPassDeadlineAt, cfg.classifyDeadlineAt]); return items.map(() => ({ alert: false, category: '정상', reason: '', priority: 'normal' })); };
  const begin = Date.now();
  await runPublicAudit({ ...BASE, publicAuditJudgeDeadlineMinutes: 20 }, world().fetchImpl, begin, classifier, NO_ADS);
  const [first, all] = seen[0];
  assert.ok(Math.abs((first - begin) - 10 * 60_000) < 5_000, '20분 중 10분');
  assert.ok(Math.abs((all - begin) - 20 * 60_000) < 5_000);
});

test('12-22: 서버 과부하로 일부만 밀린 회차는 실패가 아니라 판정 밀림으로 센다 — 전부 실패·다른 오류는 그대로 실패', async () => {
  const at = Date.parse('2026-12-22T08:00:00Z');
  const run = (failure) => runPublicAudit(BASE, world().fetchImpl, at, async (items, cfg, _f, stats) => {
    if (cfg.geminiQuotaClass !== 'escalation') { Object.assign(stats, failure); return null; }
    return null;
  }, NO_ADS);
  const overload = await run({ calls: 3, failedAttempts: 4, transientFailures: 4, serverFailures: 4, lastFailureCode: 'server' });
  assert.ok(overload.overloadDeferred > 0);
  assert.ok(!overload.errors.some((e) => e.includes('판정 보류')), overload.errors.join(' | '));
  assert.ok(overload.judgingBacklog > 0, '계속되면 따로 경고되도록 센다');
  // 12-23 실제 회차: 5xx 55 + 예산 거절 1 + 기타 일시 오류 2. 마지막 실패가 예산이어도 같은 과부하다.
  const mixed = await run({ calls: 29, failedAttempts: 58, transientFailures: 58, serverFailures: 55, budgetFailures: 1, lastFailureCode: 'daily_budget' });
  assert.ok(mixed.overloadDeferred > 0 && mixed.judgingBacklog > 0);
  assert.ok(!mixed.errors.some((e) => e.includes('판정 보류')), mixed.errors.join(' | '));
  for (const bad of [
    { calls: 0, failedAttempts: 4, transientFailures: 4, serverFailures: 4, lastFailureCode: 'server' },
    { calls: 3, failedAttempts: 5, transientFailures: 4, persistentFailures: 1, serverFailures: 4, lastFailureCode: 'auth' },
    { calls: 3, failedAttempts: 5, transientFailures: 5, serverFailures: 1, lastFailureCode: 'network' },
    { calls: 3 },
  ]) {
    const s = await run(bad);
    assert.ok(s.errors.some((e) => e.includes('판정 보류')), JSON.stringify(bad));
  }
});

test('12-22: 승격할 댓글이 있는데 하나도 못 보면 판정 밀림으로 센다(조용한 0건 방지)', () => {
  assert.equal(judgingBacklog({}, { ownedEscalationSkipped: 1575 }), 1575);
  assert.equal(judgingBacklog({}, { ownedEscalationSkipped: 500, ownedEscalationChecked: 900 }), 0);
  assert.equal(judgingBacklog({ budgetDeferred: 7 }, { ownedEscalationChecked: 900 }), 7);
  assert.equal(judgingBacklog({}, {}), 0);
});
