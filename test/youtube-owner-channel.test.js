import test from 'node:test';
import assert from 'node:assert/strict';
import {
  collectYouTubeOwnerChannels,
  inferOwnerVideoProduct,
  loadOwnerVideoRiskSignals,
  loadYouTubeOwnerChannelConfig,
  ownerCommentEvidence,
  prioritizeOwnerVideoPlans,
  shouldScanOwnerVideo,
  YOUTUBE_BRAND_HOSTILITY_CHANNEL_IDS, setOwnerVideoAdProducts, loadOwnerVideoAdProducts, saveOwnerVideoAdProducts } from '../src/youtube-owner-channel.js';
import { productGroup } from '../src/slack.js';
import { readFileSync } from 'node:fs';

function json(payload, status = 200) {
  return { ok: status >= 200 && status < 300, status, json: async () => payload, text: async () => JSON.stringify(payload) };
}

test('owner channel config includes the two existing owners and nine satellites', () => {
  const config = loadYouTubeOwnerChannelConfig({
    SUPABASE_URL: 'https://db.test', SUPABASE_SERVICE_ROLE_KEY: 'db',
    SLACK_BOT_TOKEN: 'slack', GOOGLE_ADS_CLIENT_ID: 'client', GOOGLE_ADS_CLIENT_SECRET: 'secret',
    SLACK_ASSIGNEE_SATELLITE: 'U_SAT', SLACK_ASSIGNEE_JD_SATELLITE: 'U_JD_SAT',
  });
  assert.equal(config.youtubeOwnerChannels.length, 11);
  assert.equal(config.youtubeOwnerChannels.find((row) => row.channelId === 'UCwd2ygf9KoW7t0HLSUBN-Zg').name, '잼얘박스');
  assert.equal(config.youtubeOwnerChannels.find((row) => row.name === '잼얘박스').channelCategory, '위성채널');
  assert.equal(config.youtubeOwnerChannels.find((row) => row.channelId === 'UCxfjcCvRPOPzo6PeAttO4Dg').name, '먹짱언니');
  assert.equal(config.youtubeOwnerChannels.find((row) => row.channelId === 'UCxfjcCvRPOPzo6PeAttO4Dg').lookbackDays, 60);
  assert.equal(config.youtubeOwnerChannels.find((row) => row.name === '썰박스').channelCategory, '위성채널');
  assert.equal(config.youtubeOwnerChannels.find((row) => row.name === '썰박스').lookbackDays, 14);
  assert.equal(config.slackAssignees.jd.satellite, 'U_JD_SAT');
  assert.equal(config.youtubeOwnerAlertDelayMs, 1100);
  assert.deepEqual(config.managedChannelCategories, ['위성채널', '소유 YouTube']);
  assert.equal(YOUTUBE_BRAND_HOSTILITY_CHANNEL_IDS.has('UCxfjcCvRPOPzo6PeAttO4Dg'), true);
  assert.equal(YOUTUBE_BRAND_HOSTILITY_CHANNEL_IDS.has('UCQKpvEBNiMBrGzI2f2tAFeA'), true);
  assert.equal(config.youtubeOwnerOverloadNegativeCount, 20);
  assert.equal(config.youtubeOwnerOverloadRatioPercent, 40);
  assert.equal(config.youtubeOwnerRecentNegativeDays, 7);
  assert.equal(config.youtubeOwnerRecentNegativeRescanHours, 3);
  assert.equal(config.youtubeOwnerHistoricalNegativeThreshold, 5);
  assert.equal(config.youtubeOwnerHistoricalNegativeRescanHours, 24);
  assert.equal(config.youtubeOwnerQuickMaxThreadPages, 4);
  assert.equal(config.youtubeOwnerSpikeCommentDelta, 25);
  assert.equal(config.youtubeOwnerCoverageAlertCooldownHours, 168);
});

test('comment-count gate baselines zero and scans first-positive or changed videos only', () => {
  assert.deepEqual(shouldScanOwnerVideo({ statistics: { commentCount: '0' } }, null), { due: false, reason: 'zero-baseline', current: 0 });
  assert.deepEqual(shouldScanOwnerVideo({ statistics: { commentCount: '2' } }, null), { due: true, reason: 'first-scan', current: 2 });
  assert.deepEqual(shouldScanOwnerVideo({ statistics: { commentCount: '2' } }, { last_scanned_count: 2 }), { due: false, reason: 'unchanged', current: 2 });
  assert.deepEqual(shouldScanOwnerVideo({ statistics: { commentCount: '3' } }, { last_scanned_count: 2 }), { due: true, reason: 'changed', current: 3 });
  assert.deepEqual(shouldScanOwnerVideo({ statistics: { commentCount: '0' } }, { last_scanned_count: null }), { due: true, reason: 'changed', current: 0 });
  assert.equal(shouldScanOwnerVideo({ statistics: {} }, null).reason, 'no-signal');
  assert.deepEqual(shouldScanOwnerVideo(
    { statistics: { commentCount: '27' } },
    { last_scanned_count: 26, last_scanned_at: '2026-06-01T00:00:00Z' },
    { highCommentThreshold: 200 },
  ), { due: true, reason: 'changed', current: 27 });
});

test('고댓글 영상은 댓글수 불변이어도 일일 심층검사하고 강제검사는 캐시를 우회한다', () => {
  const now = Date.parse('2026-08-24T00:00:00Z');
  const video = { id: 'viral', statistics: { commentCount: '495' } };
  const stale = { last_scanned_count: 495, last_scanned_at: '2026-08-22T00:00:00Z' };
  assert.deepEqual(shouldScanOwnerVideo(video, stale, {
    now, highCommentThreshold: 200, highCommentRescanHours: 24,
  }), { due: true, reason: 'high-comment-cadence', current: 495, highComment: true, deepScan: true });
  assert.equal(shouldScanOwnerVideo(video, { ...stale, last_scanned_at: '2026-08-23T23:00:00Z' }, {
    now, highCommentThreshold: 200, highCommentRescanHours: 24,
  }).due, false);
  assert.deepEqual(shouldScanOwnerVideo(video, stale, {
    now, forceVideoIds: new Set(['viral']), forceReclassify: true,
  }), { due: true, reason: 'forced-deep-scan', current: 495, deepScan: true, forceReclassify: true });
  assert.deepEqual(shouldScanOwnerVideo({ ...video, statistics: { commentCount: '496' } }, {
    last_scanned_count: 495, last_scanned_at: '2026-08-23T23:00:00Z',
  }, { now, highCommentThreshold: 200, highCommentRescanHours: 24 }), {
    due: true, reason: 'changed', current: 496, highComment: true,
  });
});

test('댓글 급증 영상은 24시간 딥 cadence 전이어도 즉시 딥스캔한다', () => {
  const now = Date.parse('2026-09-05T00:00:00Z');
  const recent = { last_scanned_count: 495, last_scanned_at: '2026-09-04T23:00:00Z' };
  assert.deepEqual(shouldScanOwnerVideo({ id: 'viral', statistics: { commentCount: '525' } }, recent, {
    now,
    highCommentThreshold: 200,
    highCommentRescanHours: 24,
    spikeCommentDelta: 25,
  }), {
    due: true,
    reason: 'comment-spike',
    current: 525,
    highComment: true,
    spike: true,
    increase: 30,
    deepScan: true,
  });
  assert.equal(shouldScanOwnerVideo({ id: 'viral', statistics: { commentCount: '510' } }, recent, {
    now,
    highCommentThreshold: 200,
    highCommentRescanHours: 24,
    spikeCommentDelta: 25,
  }).deepScan, undefined);
});

test('급증·강제·고댓글 딥 후보를 일반 변화보다 먼저 처리한다', () => {
  const plans = prioritizeOwnerVideoPlans([
    { video: { id: 'changed' }, decision: { due: true, reason: 'changed', current: 400 } },
    { video: { id: 'risk' }, decision: { due: true, reason: 'recent-negative-cadence', current: 20, riskScan: true } },
    { video: { id: 'deep' }, decision: { due: true, reason: 'high-comment-cadence', current: 500, deepScan: true } },
    { video: { id: 'spike' }, decision: { due: true, reason: 'comment-spike', current: 250, deepScan: true, spike: true } },
    { video: { id: 'forced' }, decision: { due: true, reason: 'forced-deep-scan', current: 10, deepScan: true } },
  ]);
  assert.deepEqual(plans.map((plan) => plan.video.id), ['forced', 'spike', 'deep', 'risk', 'changed']);
});

test('YouTube 통계보다 실측 페이지네이션 수가 크면 실측값으로 고댓글을 보정한다', () => {
  assert.equal(ownerCommentEvidence(150, {
    reportedThreadCount: 260,
    threadCount: 200,
    comments: Array.from({ length: 210 }),
  }), 260);
});

test('악플 이력이 있는 소유 영상은 공개 댓글수 불변이어도 위험도별 주기로 재스캔한다', () => {
  const now = Date.parse('2026-08-26T03:00:00Z');
  const video = { id: 'owned-risk', statistics: { commentCount: '13' } };
  const recentRisk = new Map([['owned-risk', { alertCount: 2, lastAlertAt: '2026-08-25T03:00:00Z' }]]);
  assert.deepEqual(shouldScanOwnerVideo(video, {
    last_scanned_count: 13, last_scanned_at: '2026-08-25T23:00:00Z',
  }, {
    now, riskSignals: recentRisk, recentNegativeDays: 7, recentNegativeRescanHours: 3,
  }), {
    due: true, reason: 'recent-negative-cadence', current: 13, riskScan: true,
  });
  assert.equal(shouldScanOwnerVideo(video, {
    last_scanned_count: 13, last_scanned_at: '2026-08-26T02:00:00Z',
  }, {
    now, riskSignals: recentRisk, recentNegativeDays: 7, recentNegativeRescanHours: 3,
  }).due, false);

  const historicalRisk = new Map([['owned-risk', { alertCount: 5, lastAlertAt: '2026-08-01T03:00:00Z' }]]);
  assert.deepEqual(shouldScanOwnerVideo(video, {
    last_scanned_count: 13, last_scanned_at: '2026-08-24T03:00:00Z',
  }, {
    now,
    riskSignals: historicalRisk,
    recentNegativeDays: 7,
    historicalNegativeThreshold: 5,
    historicalNegativeRescanHours: 24,
  }), {
    due: true, reason: 'historical-negative-cadence', current: 13, riskScan: true,
  });
});

test('소유 영상 위험 신호는 YouTube 알림만 집계하고 사람 유지 결정은 제외한다', async () => {
  const now = Date.parse('2026-08-26T03:00:00Z');
  const seen = [];
  const signals = await loadOwnerVideoRiskSignals({
    supabaseUrl: 'https://db.test', supabaseKey: 'db', youtubeOwnerRiskLookbackDays: 60,
  }, async (input) => {
    const url = new URL(String(input));
    seen.push(url);
    return json([
      { post_url: 'https://youtube.com/watch?v=owned1', alerted_at: '2026-08-24T00:00:00Z', review_decision: 'hidden' },
      { post_url: 'https://youtube.com/shorts/owned1', alerted_at: '2026-08-25T00:00:00Z', review_decision: null },
      { post_url: 'https://youtube.com/watch?v=owned1', alerted_at: '2026-08-26T00:00:00Z', review_decision: 'false_positive' },
      { post_url: 'https://instagram.com/p/not-youtube', alerted_at: '2026-08-26T00:00:00Z', review_decision: null },
    ]);
  }, now);
  assert.deepEqual(signals.get('owned1'), { alertCount: 2, lastAlertAt: '2026-08-25T00:00:00.000Z' });
  assert.equal(seen[0].searchParams.get('platform'), 'eq.youtube');
  assert.match(seen[0].searchParams.get('alerted_at'), /^gte\.2026-06-/);
});

test('product inference keeps organic routing useful without changing posted_at', () => {
  assert.equal(inferOwnerVideoProduct({ snippet: { title: '부모님도 홀딱 빠진 멜론바' } }), 'JD');
  assert.equal(inferOwnerVideoProduct({ snippet: { title: '라라스윗 파인트 신상' } }), 'P');
  assert.equal(inferOwnerVideoProduct({ snippet: { title: '듬뿍바 리뷰' } }), 'DB');
  assert.equal(inferOwnerVideoProduct({ snippet: { title: '떵개가 먹은 바치케 파인트' } }), 'P바치', '바치케는 파인트보다 먼저');
  assert.equal(inferOwnerVideoProduct({ snippet: { title: '크런치봉봉 신상 먹방' } }), 'BB');
  assert.equal(inferOwnerVideoProduct({ snippet: { title: '[26.11]F_V_BB초_main_261125' } }), 'BB');
  assert.equal(inferOwnerVideoProduct({ id: 'b7F8GZEogAA', snippet: { title: '먹방 하나로 30억뷰 찍은 떵개 근황' } }), 'P바치');
});

test('영상ID 상품군 override는 제목 키워드보다 우선한다(제과 라우팅)', () => {
  // 제목 키워드로는 파인트(P)지만, 지정 영상은 override로 제과에 고정된다(우선순위 검증).
  const video = { id: 'm08ivgAEkYY', snippet: { title: '라라스윗 파인트 팝업' } };
  assert.equal(inferOwnerVideoProduct(video), '제과');
  assert.equal(productGroup(inferOwnerVideoProduct(video)), 'jg');
  assert.equal(inferOwnerVideoProduct({ id: 'W2PR9iMlfYw', snippet: { title: '쓰형 맛피아 건물주4 0904' } }), '제과');
  // 카라멜 2편: 상품 없는 제목이라도 쫀득바 폴백이 아니라 제과(10-30 사용자 확인).
  assert.equal(inferOwnerVideoProduct({ id: 'L_gjhYRNS9E', snippet: { title: '카라멜 1톤 태워먹은 전설의 라라스윗 직원' } }), '제과');
  assert.equal(inferOwnerVideoProduct({ id: '3ZDNLKuVFsw', snippet: { title: '카라멜 1톤 태워먹은 전설의 중소 직원' } }), '제과');
});

test('맛피아·감자스틱은 영상ID override 없이도 제과로 분류한다(대표님 지정)', () => {
  // 이전에는 override 2건 외 맛피아/감자스틱 영상이 빙과(JD)로 새어 담당자가 어긋났다.
  assert.equal(inferOwnerVideoProduct({ id: 'zzzOther', snippet: { title: '쓰형 맛피아 건물주5 0904' } }), '제과');
  assert.equal(inferOwnerVideoProduct({ snippet: { title: '감자스틱 솔직 리뷰' } }), '제과');
  assert.equal(productGroup(inferOwnerVideoProduct({ snippet: { title: '감자스틱 신상' } })), 'jg');
});

test('collector lists recent uploads and calls commentThreads only for changed counts', async () => {
  const now = Date.parse('2026-08-20T03:00:00Z');
  const calls = [];
  const fetchImpl = async (input, init = {}) => {
    const url = new URL(String(input));
    calls.push(url);
    if (url.hostname === 'db.test' && url.pathname.endsWith('/youtube_owner_video_state')) {
      return json([
        { channel_id: 'owner-1', video_id: 'same', comment_count: 2, last_scanned_count: 2, last_scanned_at: '2026-08-19T00:00:00Z' },
        { channel_id: 'owner-1', video_id: 'stale-high', comment_count: 149, last_scanned_count: 149, last_scanned_at: '2026-08-20T02:00:00Z' },
      ]);
    }
    if (url.hostname === 'db.test' && url.pathname.endsWith('/negative_comment_alerts')) return json([]);
    if (url.hostname === 'db.test' && url.pathname.endsWith('/meta_tokens')) {
      return json([{ kind: 'youtube_owner:owner-1', token: 'refresh', expires_at: '2099-01-01T00:00:00Z' }]);
    }
    if (url.hostname === 'oauth2.googleapis.com') return json({ access_token: 'access' });
    if (url.pathname.endsWith('/channels') && url.searchParams.get('mine') === 'true') return json({ items: [{ id: 'owner-1' }] });
    if (url.pathname.endsWith('/channels')) return json({ items: [{
      id: 'owner-1', snippet: { title: '먹짱언니' }, contentDetails: { relatedPlaylists: { uploads: 'UU1' } },
    }] });
    if (url.pathname.endsWith('/playlistItems')) return json({ items: [
      { contentDetails: { videoId: 'same', videoPublishedAt: '2026-08-19T00:00:00Z' } },
      { contentDetails: { videoId: 'changed', videoPublishedAt: '2026-08-19T00:00:00Z' } },
      { contentDetails: { videoId: 'stale-high', videoPublishedAt: '2026-08-19T00:00:00Z' } },
      { contentDetails: { videoId: 'zero', videoPublishedAt: '2026-08-19T00:00:00Z' } },
      { contentDetails: { videoId: 'disabled', videoPublishedAt: '2026-08-19T00:00:00Z' } },
    ] });
    if (url.pathname.endsWith('/videos')) return json({ items: [
      { id: 'same', snippet: { channelId: 'owner-1', channelTitle: '먹짱언니', title: '쫀득바', publishedAt: '2026-08-19T00:00:00Z' }, statistics: { commentCount: '2' } },
      { id: 'changed', snippet: { channelId: 'owner-1', channelTitle: '먹짱언니', title: '멜론바', publishedAt: '2026-08-19T00:00:00Z' }, statistics: { commentCount: '1' } },
      { id: 'stale-high', snippet: { channelId: 'owner-1', channelTitle: '먹짱언니', title: '쫀득바', publishedAt: '2026-08-19T00:00:00Z' }, statistics: { commentCount: '150' } },
      { id: 'zero', snippet: { channelId: 'owner-1', channelTitle: '먹짱언니', title: '쫀득바', publishedAt: '2026-08-19T00:00:00Z' }, statistics: { commentCount: '0' } },
      { id: 'disabled', snippet: { channelId: 'owner-1', channelTitle: '먹짱언니', title: '댓글 꺼진 영상', publishedAt: '2026-08-19T00:00:00Z' }, statistics: { viewCount: '10' } },
    ] });
    if (url.pathname.endsWith('/commentThreads')) {
      const videoId = url.searchParams.get('videoId');
      return json({
        pageInfo: { totalResults: videoId === 'stale-high' ? 250 : 1 },
        items: [{
          snippet: { totalReplyCount: 0, topLevelComment: { id: `comment-${videoId}`, snippet: { authorDisplayName: 'u', textOriginal: '별로', publishedAt: '2026-08-20T00:00:00Z' } } },
        }],
      });
    }
    throw new Error(`unexpected ${url}`);
  };
  const config = loadYouTubeOwnerChannelConfig({
    SUPABASE_URL: 'https://db.test', SUPABASE_SERVICE_ROLE_KEY: 'db', SLACK_BOT_TOKEN: 'slack',
    GOOGLE_ADS_CLIENT_ID: 'client', GOOGLE_ADS_CLIENT_SECRET: 'secret',
    YOUTUBE_OWNER_CHANNELS_JSON: JSON.stringify([{ name: '먹짱언니', channelId: 'owner-1', channelCategory: '소유 YouTube' }]),
  });
  // 테스트용 토큰과 일치하는 채널만 남긴다.
  config.youtubeOwnerChannels = config.youtubeOwnerChannels.filter((row) => row.channelId === 'owner-1');
  const result = await collectYouTubeOwnerChannels(config, fetchImpl, now);
  assert.equal(result.channels, 1);
  assert.equal(result.totalConfiguredChannels, 1);
  assert.equal(result.authenticatedChannels, 1);
  assert.deepEqual(result.missingOAuthChannels, []);
  assert.equal(result.videos, 5);
  assert.equal(result.due, 2);
  assert.equal(result.deepDue, 1);
  assert.equal(result.paginationDeepDue, 1);
  assert.equal(result.unchanged, 1);
  assert.equal(result.zeroBaseline, 1);
  assert.equal(result.noSignal, 1);
  assert.equal(result.entries.length, 2);
  assert.equal(result.trackedTargets.length, 5);
  assert.equal(result.trackedTargets.find((row) => row.youtubeVideoId === 'disabled').commentsDisabled, true);
  assert.equal(result.trackedTargets.find((row) => row.youtubeVideoId === 'zero').commentsDisabled, false);
  assert.equal(result.trackedTargets.find((row) => row.youtubeVideoId === 'stale-high').youtubeCommentCount, 250);
  assert.equal(result.stateUpdates.length, 4);
  assert.ok(result.stateUpdates.every((row) => Object.hasOwn(row, 'last_scanned_count') && Object.hasOwn(row, 'last_scanned_at')));
  assert.equal(result.stateUpdates.find((row) => row.video_id === 'stale-high').last_scanned_count, 250);
  assert.equal(result.entries[0].target.source, undefined);
  assert.deepEqual(result.entries.map((entry) => entry.comments[0].id).sort(), ['comment-changed', 'comment-stale-high']);
  assert.equal(calls.filter((url) => url.pathname.endsWith('/commentThreads')).length, 2);
});

test('collector isolates one owner OAuth failure and continues another owner', async () => {
  const fetchImpl = async (input, init = {}) => {
    const url = new URL(String(input));
    if (url.hostname === 'db.test' && url.pathname.endsWith('/youtube_owner_video_state')) return json([]);
    if (url.hostname === 'db.test' && url.pathname.endsWith('/negative_comment_alerts')) return json([]);
    if (url.hostname === 'db.test' && url.pathname.endsWith('/meta_tokens')) return json([
      { kind: 'youtube_owner:bad', token: 'bad-refresh' },
      { kind: 'youtube_owner:good', token: 'good-refresh' },
    ]);
    if (url.hostname === 'oauth2.googleapis.com') {
      const refresh = new URLSearchParams(String(init.body)).get('refresh_token');
      return refresh === 'bad-refresh' ? json({ error: 'invalid_grant' }, 400) : json({ access_token: 'access' });
    }
    if (url.pathname.endsWith('/channels') && url.searchParams.get('mine') === 'true') return json({ items: [{ id: 'good' }] });
    if (url.pathname.endsWith('/channels')) return json({ items: [{ id: 'good', snippet: { title: 'good' }, contentDetails: { relatedPlaylists: { uploads: 'UU' } } }] });
    if (url.pathname.endsWith('/playlistItems')) return json({ items: [] });
    throw new Error(`unexpected ${url}`);
  };
  const config = loadYouTubeOwnerChannelConfig({
    SUPABASE_URL: 'https://db.test', SUPABASE_SERVICE_ROLE_KEY: 'db', SLACK_BOT_TOKEN: 'slack',
    GOOGLE_ADS_CLIENT_ID: 'client', GOOGLE_ADS_CLIENT_SECRET: 'secret',
    YOUTUBE_OWNER_CHANNELS_JSON: JSON.stringify([
      { name: 'bad', channelId: 'bad' }, { name: 'good', channelId: 'good' },
    ]),
  });
  config.youtubeOwnerChannels = config.youtubeOwnerChannels.filter((row) => ['bad', 'good'].includes(row.channelId));
  const result = await collectYouTubeOwnerChannels(config, fetchImpl);
  assert.equal(result.channels, 1);
  assert.equal(result.channelFailures.length, 1);
  assert.equal(result.channelFailures[0].channelId, 'bad');
});

test('collector reports configured channels without owner OAuth instead of shrinking the denominator', async () => {
  const fetchImpl = async (input) => {
    const url = new URL(String(input));
    if (url.hostname === 'db.test' && url.pathname.endsWith('/youtube_owner_video_state')) return json([]);
    if (url.hostname === 'db.test' && url.pathname.endsWith('/negative_comment_alerts')) return json([]);
    if (url.hostname === 'db.test' && url.pathname.endsWith('/meta_tokens')) {
      return json([{ kind: 'youtube_owner:connected', token: 'refresh' }]);
    }
    if (url.hostname === 'oauth2.googleapis.com') return json({ access_token: 'access' });
    if (url.pathname.endsWith('/channels') && url.searchParams.get('mine') === 'true') return json({ items: [{ id: 'connected' }] });
    if (url.pathname.endsWith('/channels')) return json({ items: [{
      id: 'connected', snippet: { title: 'connected' }, contentDetails: { relatedPlaylists: { uploads: 'UU' } },
    }] });
    if (url.pathname.endsWith('/playlistItems')) return json({ items: [] });
    throw new Error(`unexpected ${url}`);
  };
  const config = loadYouTubeOwnerChannelConfig({
    SUPABASE_URL: 'https://db.test', SUPABASE_SERVICE_ROLE_KEY: 'db', SLACK_BOT_TOKEN: 'slack',
    GOOGLE_ADS_CLIENT_ID: 'client', GOOGLE_ADS_CLIENT_SECRET: 'secret',
    YOUTUBE_OWNER_CHANNELS_JSON: JSON.stringify([
      { name: '연결됨', channelId: 'connected' },
      { name: '미연결', channelId: 'missing' },
    ]),
  });
  config.youtubeOwnerChannels = config.youtubeOwnerChannels.filter((row) => ['connected', 'missing'].includes(row.channelId));

  const result = await collectYouTubeOwnerChannels(config, fetchImpl);
  assert.equal(result.totalConfiguredChannels, 2);
  assert.equal(result.authenticatedChannels, 1);
  assert.equal(result.channels, 1);
  assert.deepEqual(result.missingOAuthChannels, [{
    name: '미연결', channelId: 'missing', channelCategory: '소유 YouTube',
  }]);
});

// 2026-10-07~ 사고 재현: 방금 발급·검증된 토큰을 channels는 받아주고 playlistItems가 401(authError)로 거부.
// 같은 커밋에서 회차마다 다른 채널·엔드포인트가 실패 → 요청 단위 토큰 재발급+1회 재시도로 흡수해야 한다.
function authFlakyFetch({ rejectAlways = false, rejectVerify = false, transientSameToken = false } = {}) {
  const issued = [];
  const seen = [];
  const tokeninfo = [];
  let transientRejections = 0;
  const fetchImpl = async (input, init = {}) => {
    const url = new URL(String(input));
    if (url.hostname === 'db.test' && url.pathname.endsWith('/youtube_owner_video_state')) return json([]);
    if (url.hostname === 'db.test' && url.pathname.endsWith('/negative_comment_alerts')) return json([]);
    if (url.hostname === 'db.test' && url.pathname.endsWith('/meta_tokens')) {
      return json([{ kind: 'youtube_owner:owner-1', token: 'refresh', expires_at: '2099-01-01T00:00:00Z' }]);
    }
    if (url.hostname === 'oauth2.googleapis.com' && url.pathname === '/tokeninfo') {
      tokeninfo.push(new URLSearchParams(String(init.body)).get('access_token'));
      return json({ expires_in: '3500', scope: 'https://www.googleapis.com/auth/youtube.force-ssl' });
    }
    if (url.hostname === 'oauth2.googleapis.com') {
      const token = `access-${issued.length + 1}`;
      issued.push(token);
      return json({ access_token: token });
    }
    const bearer = String(init.headers?.Authorization || '').replace(/^Bearer /, '');
    seen.push(`${url.pathname.split('/').at(-1)}:${bearer}`);
    if (url.pathname.endsWith('/channels') && url.searchParams.get('mine') === 'true') {
      if (rejectVerify && bearer === 'access-1') return json({ error: { code: 401, errors: [{ reason: 'authError' }] } }, 401);
      return json({ items: [{ id: 'owner-1' }] });
    }
    if (url.pathname.endsWith('/channels')) return json({ items: [{
      id: 'owner-1', snippet: { title: '먹짱언니' }, contentDetails: { relatedPlaylists: { uploads: 'UU1' } },
    }] });
    // 첫 토큰(access-1)은 playlistItems부터 거부. rejectAlways면 어떤 토큰도 거부(실제 폐기).
    const rejected = rejectAlways
      || (transientSameToken ? transientRejections++ === 0 : bearer === 'access-1');
    if (rejected) return json({ error: { code: 401, errors: [{ reason: 'authError' }] } }, 401);
    if (url.pathname.endsWith('/playlistItems')) return json({ items: [
      { contentDetails: { videoId: 'v1', videoPublishedAt: '2026-10-07T00:00:00Z' } },
    ] });
    if (url.pathname.endsWith('/videos')) return json({ items: [
      { id: 'v1', snippet: { channelId: 'owner-1', channelTitle: '먹짱언니', title: '쫀득바', publishedAt: '2026-10-07T00:00:00Z' }, statistics: { commentCount: '1' } },
    ] });
    if (url.pathname.endsWith('/commentThreads')) return json({ pageInfo: { totalResults: 1 }, items: [{
      snippet: { totalReplyCount: 0, topLevelComment: { id: 'c1', snippet: { authorDisplayName: 'u', textOriginal: '별로', publishedAt: '2026-10-07T01:00:00Z' } } },
    }] });
    throw new Error(`unexpected ${url}`);
  };
  const config = loadYouTubeOwnerChannelConfig({
    SUPABASE_URL: 'https://db.test', SUPABASE_SERVICE_ROLE_KEY: 'db', SLACK_BOT_TOKEN: 'slack',
    GOOGLE_ADS_CLIENT_ID: 'client', GOOGLE_ADS_CLIENT_SECRET: 'secret',
    YOUTUBE_OWNER_CHANNELS_JSON: JSON.stringify([{ name: '먹짱언니', channelId: 'owner-1', channelCategory: '소유 YouTube' }]),
  });
  config.youtubeOwnerChannels = config.youtubeOwnerChannels.filter((row) => row.channelId === 'owner-1');
  config.youtubeOwnerAuthRetryDelaysMs = [0];
  return { fetchImpl, config, issued, seen, tokeninfo };
}

test('owner collector re-mints the token once when YouTube rejects a just-verified token with 401', async () => {
  const { fetchImpl, config, issued, seen, tokeninfo } = authFlakyFetch();
  const result = await collectYouTubeOwnerChannels(config, fetchImpl, Date.parse('2026-10-08T01:00:00Z'));
  assert.deepEqual(result.channelFailures, []);
  assert.equal(result.channels, 1);
  assert.equal(result.authRefreshes, 1);
  assert.deepEqual(issued, ['access-1', 'access-2']);
  // 거부된 요청은 새 토큰으로 재시도, 이후 요청(videos·commentThreads)도 새 토큰.
  assert.deepEqual(seen.filter((row) => !row.startsWith('channels')), [
    'playlistItems:access-1', 'playlistItems:access-1', 'playlistItems:access-2',
    'videos:access-2', 'commentThreads:access-2',
  ]);
  assert.equal(result.entries.length, 1);
  assert.equal(result.stateUpdates.length, 1, '재시도가 중간 결과를 중복시키지 않는다');
  assert.equal(result.ownerAccessTokens.get('owner-1'), 'access-2', '과부하 프로브도 새 토큰');
  // 진단: 거부된 토큰(access-1)만 tokeninfo로 조회.
  assert.deepEqual(tokeninfo, ['access-1']);
});

test('owner collector caps token re-mints and records the channel failure when 401 persists', async () => {
  const { fetchImpl, config, issued } = authFlakyFetch({ rejectAlways: true });
  const result = await collectYouTubeOwnerChannels(config, fetchImpl, Date.parse('2026-10-08T01:00:00Z'));
  assert.equal(result.channels, 0);
  assert.equal(result.channelFailures.length, 1);
  assert.match(result.channelFailures[0].error, /playlistItems failed \(401\)/);
  const events = result.channelFailures[0].authEvents;
  assert.equal(events.length, 5);
  assert.ok(events.every((e) => e.endpoint === 'playlistItems' && e.sameToken === false && e.retryStatus === 401
    && e.sameTokenRetryStatus === 401 && e.refreshed === true
    && e.tokeninfo.status === 200 && e.tokeninfo.youtubeScope === true));
  assert.ok(!JSON.stringify(events).includes('access-'), '토큰 값 비기록');
  assert.equal(issued.length, 6, `재발급 상한(최초 1 + 재시도 5): ${issued.length}`);
});

test('tokeninfo상 유효한 토큰을 YouTube만 일시 거부하면 재발급 없이 같은 토큰으로 회복한다', async () => {
  const harness = authFlakyFetch({ transientSameToken: true });
  const result = await collectYouTubeOwnerChannels(
    harness.config, harness.fetchImpl, Date.parse('2026-10-08T01:00:00Z'),
  );
  assert.deepEqual(result.channelFailures, []);
  assert.equal(result.channels, 1);
  assert.equal(result.authRefreshes, 0, '유효 토큰을 불필요하게 재발급하지 않는다');
  assert.deepEqual(harness.issued, ['access-1']);
  assert.equal(result.ownerAccessTokens.get('owner-1'), 'access-1');
});

test('owner token verify (channels mine) also re-mints once on 401, and failures carry the stage', async () => {
  const ok = authFlakyFetch({ rejectVerify: true });
  // verify가 access-1 거부 → access-2로 통과. 이후 수집도 access-2라 정상.
  const result = await collectYouTubeOwnerChannels(ok.config, ok.fetchImpl, Date.parse('2026-10-08T01:00:00Z'));
  assert.deepEqual(result.channelFailures, []);
  assert.equal(result.channels, 1);
  assert.deepEqual(ok.seen.slice(0, 2), ['channels:access-1', 'channels:access-2']);

  const dead = authFlakyFetch({ rejectAlways: true });
  const failed = await collectYouTubeOwnerChannels(dead.config, dead.fetchImpl, Date.parse('2026-10-08T01:00:00Z'));
  assert.equal(failed.channelFailures[0].stage, 'collect', 'verify(mine)는 통과, 수집 단계에서 실패');
});

test('2026-10-16 재발방지: 소유채널 로더 담당자 = 단일 정본(loadSlackAssignees), 쫀득바 인지광고 스레드는 jd.primary', async () => {
  const { loadSlackAssignees } = await import('../src/config.js');
  const { ownerThreadRoute } = await import('../src/youtube-owner-channel-run.js');
  const env = {
    SUPABASE_URL: 'https://db.test', SUPABASE_SERVICE_ROLE_KEY: 'svc', SLACK_BOT_TOKEN: 'x',
    GOOGLE_ADS_CLIENT_ID: 'c', GOOGLE_ADS_CLIENT_SECRET: 's',
    SLACK_ASSIGNEE_OTHER: 'U_OTHER', SLACK_ASSIGNEE_AWARENESS: 'U_HWANG',
    SLACK_ASSIGNEE_JD_PRIMARY: 'U_KIMBD', SLACK_ASSIGNEE_JD_SATELLITE: 'U_KIMBN', SLACK_ASSIGNEE_JD_VIRAL: 'U_KIMBD',
    SLACK_ASSIGNEE_PBACHI: 'U_LEEJW', SLACK_ASSIGNEE_JG_PRIMARY: 'U_MO', SLACK_ASSIGNEE_P_OWNED_YOUTUBE: 'U_PARK',
  };
  const now = Date.parse('2026-10-16T01:05:00+09:00');
  const owner = loadYouTubeOwnerChannelConfig(env, now).slackAssignees;
  const canonical = loadSlackAssignees(env, now);
  for (const key of ['jd', 'p', 'jg', 'pbachi', 'pbachiMukstar', 'sponsorshipCreators', 'awareness', 'owned']) {
    assert.deepEqual(owner[key], canonical[key], `owner loader must not override ${key}`);
  }
  // 소유 YouTube(쫀득바)는 '[쫀득바] 인지 광고' 스레드로 묶이고 담당은 김바다(jd.primary) — 황경원(awareness) 아님.
  const route = ownerThreadRoute({ productName: 'JD', channelCategory: '소유 YouTube' }, owner);
  assert.equal(route.scopeKey, '쫀득바|인지 광고');
  assert.equal(route.assignee, 'U_KIMBD');
  assert.equal(ownerThreadRoute({ productName: 'JD멜', channelCategory: '위성채널' }, owner).assignee, 'U_KIMBN');
});

test('2026-10-28 재발방지: 같은 영상 state 행이 두 번 들어와도 한 번만 upsert하고, 실패 시 오류 본문을 남긴다', async () => {
  const { saveOwnerVideoStates, dedupeOwnerStateRows } = await import('../src/youtube-owner-channel.js');
  const row = (video, count) => ({ channel_id: 'UC1', video_id: video, comment_count: count });
  assert.deepEqual(dedupeOwnerStateRows([row('a', 1), row('b', 2), row('a', 3)]), [row('a', 3), row('b', 2)]);
  let sent;
  const saved = await saveOwnerVideoStates({ supabaseUrl: 'https://db', supabaseKey: 'k' }, [row('a', 1), row('a', 3)], async (url, init) => {
    sent = JSON.parse(init.body);
    return { ok: true, status: 201, text: async () => '' };
  });
  assert.equal(saved, 1);
  assert.deepEqual(sent, [row('a', 3)]);
  await assert.rejects(
    saveOwnerVideoStates({ supabaseUrl: 'https://db', supabaseKey: 'k' }, [row('a', 1)], async () => ({
      ok: false, status: 500, text: async () => '{"code":"57014","message":"canceling statement due to statement timeout"}',
    })),
    /UPSERT failed \(500\): .*57014/,
  );
});

test('5q7z3FExo_Q 재발방지: 워크플로의 OWNED_BRAND_ESCALATION_MODEL이 소유채널 설정까지 전달된다', () => {
  // 09-21~10-28: 워크플로 env는 있었지만 소유채널 설정(loadMetaAdsConfig 기반)이 이 키를 읽지 않아
  // 강한 모델 2차 판정이 한 번도 돌지 않았다. 워크플로 파일 값을 그대로 넣어 배선을 검증한다.
  const yml = readFileSync(new URL('../.github/workflows/youtube-owner-channel.yml', import.meta.url), 'utf8');
  // 값은 `${{ inputs.escalation_model || '<기본 모델>' }}` 형태라 스케줄 실행이 쓰는 기본 모델을 뽑는다.
  const line = yml.match(/^\s+OWNED_BRAND_ESCALATION_MODEL:(.*)$/m)?.[1] || '';
  const model = line.match(/'([^']+)'/)?.[1] || line.trim();
  assert.match(model, /^gemini-|^claude/, 'OWNED_BRAND_ESCALATION_MODEL 기본 모델을 읽을 수 있어야 함');
  assert.doesNotMatch(model, /^gemini-(3\.1-pro|2\.5-pro)$/, '404 확인된 모델로 되돌리면 안 됨');
  assert.ok(model, 'youtube-owner-channel.yml에 OWNED_BRAND_ESCALATION_MODEL이 있어야 함');
  const config = loadYouTubeOwnerChannelConfig({
    SUPABASE_URL: 'https://db.test', SUPABASE_SERVICE_ROLE_KEY: 'db',
    SLACK_BOT_TOKEN: 'slack', GOOGLE_ADS_CLIENT_ID: 'client', GOOGLE_ADS_CLIENT_SECRET: 'secret',
    GEMINI_API_KEY: 'gem', OWNED_BRAND_ESCALATION_MODEL: model,
  });
  assert.equal(config.ownedBrandEscalationModel, model);
  assert.ok(config.geminiKey, '강한 Gemini 모델 호출에 필요한 키도 전달돼야 함');
});

test('10-30 오배정 재발방지: 광고 소재명 제목의 "제과"·"새우깡"은 제과로 추론(JD 폴백 금지)', () => {
  assert.equal(inferOwnerVideoProduct({ id: 'x', snippet: { title: '[26.10]F_V_BT틱_인지_CU1위_숏츠형_전화통화형.새우깡제친_var2.릴스_점주이모VS조카_요즘CU.X__이선민_261029_제과_김하영' } }), '제과');
  assert.equal(inferOwnerVideoProduct({ id: 'y', snippet: { title: '멜론 좋아하면 무조건 좋아할 아이스크림' } }), 'JD');
});

// 12-18: 광고 소재로 쓴 소유 영상(제목에 상품 없음)은 재감사가 저장한 광고 상품을 제목보다 먼저 쓴다.
test('소유 영상 상품: 지정 > 광고 소재 상품 > 제목, 크봉 제목은 항상 크봉', async () => {
  try {
    setOwnerVideoAdProducts({ SKSALkrvPFY: 'BB', m08ivgAEkYY: 'JD' });
    assert.equal(inferOwnerVideoProduct({ id: 'SKSALkrvPFY', snippet: { title: '안성재도 인정한 철가방 요리사' } }), 'BB');
    assert.equal(inferOwnerVideoProduct({ id: 'm08ivgAEkYY', snippet: { title: '' } }), '제과', '영상 지정이 먼저');
    assert.equal(inferOwnerVideoProduct({ id: 'other', snippet: { title: '딸기연유 쫀득바 먹방' } }), 'JD딸연');
    setOwnerVideoAdProducts({});
    assert.equal(inferOwnerVideoProduct({ id: 'SKSALkrvPFY', snippet: { title: '안성재도 인정한 철가방 요리사' } }), 'JD', '목록 없으면 예전대로 제목');
    const config = { supabaseUrl: 'https://db.test', supabaseKey: 'k' };
    const ok = async () => ({ ok: true, json: async () => [{ targets: { v1: 'P' } }] });
    assert.equal(await loadOwnerVideoAdProducts(config, ok), 1);
    assert.equal(inferOwnerVideoProduct({ id: 'v1', snippet: { title: '' } }), 'P');
    assert.equal(await loadOwnerVideoAdProducts(config, async () => { throw new Error('down'); }), -1, '실패해도 던지지 않는다');
    assert.equal(inferOwnerVideoProduct({ id: 'v1', snippet: { title: '' } }), 'JD', '실패 시 목록 비움 → 제목');
    let calls = 0;
    assert.equal(await saveOwnerVideoAdProducts(config, {}, async () => { calls += 1; return { ok: true }; }), 0);
    assert.equal(calls, 0, '빈 목록으로 좋은 목록을 덮지 않는다');
    let body;
    assert.equal(await saveOwnerVideoAdProducts(config, { v1: 'BB' }, async (u, init) => { body = JSON.parse(init.body); return { ok: true }; }), 1);
    assert.deepEqual([body[0].id, body[0].targets], [2, { v1: 'BB' }], 'GAS 캐시(id=1)가 아닌 id=2 행');
  } finally { setOwnerVideoAdProducts({}); }
});
