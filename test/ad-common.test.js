import test from 'node:test';
import assert from 'node:assert/strict';
import {
  adClassificationLedgerKey,
  awarenessProductName,
  dailyAdRunKey,
  hasAdRunToday,
  inAdMorningWindow,
} from '../src/ad-common.js';

test('인지 광고 캠페인명 파인트는 P로, 그 외와 JD복은 기존 상품을 유지한다', () => {
  assert.equal(awarenessProductName('JD', '[빙과] 파인트 인지', '소재'), 'P');
  assert.equal(awarenessProductName('JD', '[빙과] 크런치봉봉 인지', '소재'), 'BB');
  assert.equal(awarenessProductName('JD', '', '[26.11]F_V_BB말_main_빙과_홍길동'), 'BB');
  assert.equal(awarenessProductName('JD', '', '크봉 인지 소재'), 'BB');
  assert.equal(awarenessProductName('JD', '', '[파인트] 인지 소재'), 'P');
  assert.equal(awarenessProductName('JD', '[빙과] 쫀득바 인지', '소재'), 'JD');
  assert.equal(awarenessProductName('JD복', '[빙과] 파인트 인지', '소재'), 'JD복');
  // 'P팝' 코드만 있는 파인트 캠페인(10-30), 'P바치'는 바치케라 파인트로 바꾸지 않는다.
  assert.equal(awarenessProductName('JD', '[26.10]인지_P팝_유튜브', ''), 'P');
  assert.equal(awarenessProductName('JD', '', '[26.10]F_V_P팝_숏츠_빙과_정요한'), 'P');
  assert.notEqual(awarenessProductName('JD', '[26.10]인지_P바치', ''), 'P');
});

test('인지 광고 캠페인명·소재명 블트하/제과는 JG로 분류하고 JD복은 최우선 보호한다', () => {
  assert.equal(awarenessProductName('JD', '[제과] 블트하 인지', '소재'), 'JG');
  assert.equal(awarenessProductName('JD', '', '[26.09] 블트하 소재'), 'JG');
  assert.equal(awarenessProductName('JD복', '[제과] 블트하 인지', 'JD복 소재'), 'JD복');
  // JD그사(그릭사과 쫀득바)도 같은 보호 — 파인트·제과 단어가 섞인 캠페인이어도 쫀득바로 남는다.
  assert.equal(awarenessProductName('JD', '[빙과] 파인트·쫀득바 인지', '[26.11]F_V_JD그사_소재'), 'JD');
  assert.equal(awarenessProductName('JD', '[제과] 블트하 인지', '[26.11]F_V_JD그사_소재'), 'JD');
  assert.equal(awarenessProductName('JD그사', '[빙과] 파인트 인지', '소재'), 'JD그사');
  // 대표님 지정: 맛피아·감자스틱도 제과(JG)다.
  assert.equal(awarenessProductName('JD', '[제과] 맛피아 인지', '소재'), 'JG');
  assert.equal(awarenessProductName('JD', '', '감자스틱 소재'), 'JG');
});

test('inAdMorningWindow: prefix별 FORCE·KST 창 판정', () => {
  const kst9 = Date.parse('2026-08-14T00:10:00Z'); // KST 09
  const kst12 = Date.parse('2026-08-14T03:10:00Z'); // KST 12
  assert.equal(inAdMorningWindow(kst9, {}, 'TIKTOK_ADS'), true);
  assert.equal(inAdMorningWindow(kst12, {}, 'TIKTOK_ADS'), false);
  // FORCE는 시간 무관 실행
  assert.equal(inAdMorningWindow(kst12, { YOUTUBE_ADS_FORCE: 'true' }, 'YOUTUBE_ADS'), true);
  // 창 커스텀(prefix별 env)
  assert.equal(inAdMorningWindow(kst12, { META_ADS_WINDOW_START: '8', META_ADS_WINDOW_END: '13' }, 'META_ADS'), true);
  // 다른 prefix의 FORCE는 영향 없음
  assert.equal(inAdMorningWindow(kst12, { META_ADS_FORCE: 'true' }, 'TIKTOK_ADS'), false);
});

test('dailyAdRunKey: scope·id·KST 날짜 조합(자정 경계)', () => {
  assert.equal(dailyAdRunKey('tiktok-ads', 'adv1', Date.parse('2026-08-13T23:10:00Z')), 'daily:tiktok-ads:adv1:2026-08-14');
  assert.equal(dailyAdRunKey('youtube-ads', '123', Date.parse('2026-08-14T01:00:00Z')), 'daily:youtube-ads:123:2026-08-14');
});

test('문맥판정 보류가 있으면 일일 성공키 대신 재시도 가능한 실행별 원장키를 쓴다', () => {
  const daily = 'daily:tiktok-ads:adv1:2026-08-26';
  assert.equal(adClassificationLedgerKey('tiktok-ads', daily, {}, 1, {}), daily);
  assert.equal(
    adClassificationLedgerKey('tiktok-ads', daily, { llmDeferredComments: 3 }, 1, { GITHUB_RUN_ID: '99', GITHUB_RUN_ATTEMPT: '2' }),
    'tiktok-ads-deferred:99:2',
  );
});

test('hasAdRunToday: 원장 행 있으면 true, 조회 실패·미설정은 false(fail-open)', async () => {
  const cfg = { supabaseUrl: 'https://db', supabaseKey: 'k' };
  let requested;
  assert.equal(await hasAdRunToday(cfg, 'daily:x:1:2026-08-14', async (u) => { requested = u; return { ok: true, json: async () => [{ run_key: 'x' }] }; }), true);
  assert.match(requested, /run_key=eq.daily%3Ax%3A1%3A2026-08-14/);
  assert.equal(await hasAdRunToday(cfg, 'k', async () => ({ ok: true, json: async () => [] })), false);
  assert.equal(await hasAdRunToday(cfg, 'k', async () => ({ ok: false })), false);        // 조회 실패 = fail-open false
  assert.equal(await hasAdRunToday({}, 'k', async () => { throw new Error('down'); }), false); // supabase 미설정
});

test('인지 광고: 딸연 광고명은 JD딸연으로 남기고, 파인트·다른 기본 상품은 건드리지 않는다', () => {
  assert.equal(awarenessProductName('JD', '', '[26.12]F_V_JD딸연_main'), 'JD딸연');
  assert.equal(awarenessProductName('JD', '딸기 연유 캠페인', ''), 'JD딸연');
  assert.equal(awarenessProductName('JD', '파인트 딸연', ''), 'P');
  assert.equal(awarenessProductName('P', '', '딸연'), 'P');
  assert.equal(awarenessProductName('JD', '', '크봉 딸연'), 'BB');
});
