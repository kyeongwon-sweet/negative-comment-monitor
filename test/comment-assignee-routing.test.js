import test from 'node:test';
import assert from 'node:assert/strict';
import { loadSlackAssignees } from '../src/config.js';
import { assigneeForTarget, buildAlertBlocks } from '../src/slack.js';
import { ownerThreadRoute } from '../src/youtube-owner-channel-run.js';

const assignees = loadSlackAssignees({
  SLACK_ASSIGNEE_JD_PRIMARY: 'U_BADA',
  SLACK_ASSIGNEE_JD_VIRAL: 'U_HYEONGSEON',
  SLACK_ASSIGNEE_JD_AWARENESS: 'U_HYEONGSEON',
  SLACK_ASSIGNEE_BB_PRIMARY: 'U_JAEWON',
  SLACK_ASSIGNEE_BB_SPONSORSHIP: 'U_YEWON',
  SLACK_ASSIGNEE_BB_VIRAL_BANNER: 'U_HYEONGSEON',
  SLACK_ASSIGNEE_BB_VIRAL_VIDEO: 'U_HYEONGSEON',
  SLACK_ASSIGNEE_BB_AWARENESS: 'U_SEONGMI',
  SLACK_ASSIGNEE_SATELLITE_OVERRIDE: 'U_YONGJIN',
  SLACK_ASSIGNEE_SATELLITE: 'U_OLD_SATELLITE',
  SLACK_ASSIGNEE_JD_SATELLITE: 'U_OLD_JD_SATELLITE',
  SLACK_ASSIGNEE_P_AWARENESS: 'U_P_AWARENESS',
  SLACK_ASSIGNEE_P_ADDITIONAL: 'U_P_ADDITIONAL',
  SLACK_ASSIGNEE_PBACHI: 'U_PBACHI',
  SLACK_ASSIGNEE_JG_PRIMARY: 'U_JG',
  SLACK_ASSIGNEE_JG_ADDITIONAL: 'U_JG_ADDITIONAL',
  SLACK_ASSIGNEE_SPONSORSHIP_CREATORS: '[{"creator":"테스트 제작자","assignee":"U_CREATOR"}]',
});

function assertRoute(productName, channelCategory, primary, cardIds, source = '') {
  const target = {
    productName, channelCategory, source,
    url: 'https://example.com', channelName: '테스트 제작자',
    extraAssignees: ['U_CREATIVE'],
  };
  const comment = { id: 'c1', platform: 'youtube', text: '테스트', risk: {} };
  const label = `${productName} / ${channelCategory} / ${source}`;
  assert.equal(assigneeForTarget(target, assignees), primary, label);
  if (channelCategory === '소유 YouTube' || channelCategory === '위성채널') {
    assert.equal(ownerThreadRoute(target, assignees).assignee, primary, label);
    assert.equal(target.channelCategory, channelCategory, label);
  }
  const block = buildAlertBlocks(target, comment, undefined, assignees)
    .find((entry) => entry.text?.text?.startsWith('*담당자*\n'));
  assert.equal(block?.text?.text, `*담당자*\n${cardIds.map((id) => `<@${id}>`).join(' ')}`, label);
}

test('쫀득바·크봉이 지정 카테고리는 소재 제작자보다 전담자를 우선한다', () => {
  for (const product of ['JD복', 'BB말']) {
    const jd = product.startsWith('JD');
    for (const category of ['바이럴 (배너)', '바이럴 (영상)']) {
      assertRoute(product, category, 'U_HYEONGSEON', ['U_HYEONGSEON']);
    }
    for (const category of ['협찬 (인플루언서)', '협찬 (파워채널/먹스타)', '협찬 (파워채널/매거진)']) {
      const sponsor = jd ? 'U_BADA' : 'U_YEWON';
      assertRoute(product, category, sponsor, [sponsor]);
    }
    const awareness = jd ? 'U_HYEONGSEON' : 'U_SEONGMI';
    for (const source of ['meta_ads', 'tiktok_ads', 'youtube_ads']) {
      assertRoute(product, '인지 광고', awareness, [awareness], source);
    }
    assertRoute(product, '소유 YouTube', awareness, [awareness]);
  }
});

test('공통 위성 담당은 파인트·제과를 제외하고 적용되며 다른 카테고리는 그대로다', () => {
  for (const product of ['JD멜', 'BB초', 'P바치', 'DB혼']) {
    assertRoute(product, '위성채널', 'U_YONGJIN', ['U_YONGJIN']);
  }
  assertRoute('P혼', '위성채널', 'U_OLD_SATELLITE', ['U_OLD_SATELLITE', 'U_CREATIVE']);
  assertRoute('JG', '위성채널', 'U_JG', ['U_JG', 'U_JG_ADDITIONAL']);
  assertRoute('P혼', '인지 광고', 'U_P_AWARENESS', ['U_P_AWARENESS', 'U_P_ADDITIONAL'], 'youtube_ads');
  assertRoute('JG', '인지 광고', 'U_JG', ['U_JG', 'U_JG_ADDITIONAL'], 'meta_ads');
  assertRoute('BB초', '온드미디어', 'U_JAEWON', ['U_JAEWON']);
  assertRoute('JD멜', '온드미디어', 'U_BADA', ['U_BADA', 'U_CREATIVE']);
  assertRoute('P바치', '협찬 (인플루언서)', 'U_PBACHI', ['U_CREATOR']);
});

// 12-18 사용자: "JD딸연 관련 소재는 모두 김바다님" — 카테고리·위성 무관 쫀득바 대표 담당(jd.primary).
test('JD딸연은 모든 카테고리에서 김바다(jd.primary) 한 명에게 간다', () => {
  for (const category of ['인지 광고', '소유 YouTube', '바이럴 (배너)', '바이럴 (영상)', '협찬 (인플루언서)', '위성채널', '온드미디어']) {
    assertRoute('JD딸연', category, 'U_BADA', ['U_BADA']);
  }
  // 인지 광고는 상품명이 'JD'로 접혀도 광고명에 딸연이 있으면 같다.
  const ad = { productName: 'JD', channelCategory: '인지 광고', adTitle: '[26.12]F_V_JD딸연_main_261218_빙과_정요한', source: 'meta_ads' };
  assert.equal(assigneeForTarget(ad, assignees), 'U_BADA');
  // 다른 쫀득바는 그대로(인지=오형선), 크봉 단어가 있으면 크봉 규칙이 먼저.
  assertRoute('JD멜', '인지 광고', 'U_HYEONGSEON', ['U_HYEONGSEON'], 'meta_ads');
  assertRoute('BB바', '인지 광고', 'U_SEONGMI', ['U_SEONGMI'], 'meta_ads');
});
