import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildYouTubeAdEntries,
  fetchMatchingGoogleAdsCampaigns,
  fetchYouTubeVideoCommentsWithMeta,
  loadYouTubeAdsConfig,
} from '../src/youtube-ads.js';
import { hasYouTubeAdsRunToday, inYouTubeAdsWindow, ownerModerationConfigFromAds, retrySlackRateLimit, runYouTubeAds, youtubeDailyRunKey } from '../src/youtube-ads-run.js';

const CFG = {
  googleAdsApiBase: 'https://googleads.test',
  googleAdsApiVersion: 'v25',
  googleAdsDeveloperToken: 'dev',
  googleAdsLoginCustomerId: '3234668229',
  googleAdsCustomerIds: [],
  googleAdsClientId: 'client',
  googleAdsClientSecret: 'secret',
  googleAdsRefreshToken: 'ads-refresh',
  youtubeRefreshToken: 'youtube-refresh',
  youtubeApiBase: 'https://youtube.test/youtube/v3',
  youtubeAdsChannelId: 'channel-1',
  youtubeAdsCampaignNameFilter: '빙과',
  youtubeAdsProductName: 'JD',
  youtubeAdsChannelCategory: '인지 광고',
  youtubeAdsLookbackDays: 14,
  youtubeAdsMaxThreadPages: 10,
  youtubeAdsAlertAfter: '2026-08-01T00:00:00Z',
  brandContext: '라라스윗 쫀득바',
  videoAssignees: { '정요한': 'U_VIDEO' },
};

function jsonResponse(payload, status = 200) {
  return { ok: status >= 200 && status < 300, status, json: async () => payload, text: async () => JSON.stringify(payload) };
}

test('댓글 조회는 pageInfo 실측치와 페이지 잘림 여부를 함께 반환한다', async () => {
  const result = await fetchYouTubeVideoCommentsWithMeta({
    youtubeApiBase: 'https://youtube.test/youtube/v3',
    youtubeAdsMaxThreadPages: 1,
    youtubeAdsMaxReplyPages: 1,
  }, 'video-1', 'access', async () => jsonResponse({
    pageInfo: { totalResults: 250 },
    nextPageToken: 'next',
    items: [{
      snippet: {
        totalReplyCount: 0,
        topLevelComment: {
          id: 'comment-1',
          snippet: { authorDisplayName: 'u', textOriginal: 'text', publishedAt: '2026-09-05T00:00:00Z' },
        },
      },
    }],
  }));
  assert.equal(result.reportedThreadCount, 250);
  assert.equal(result.threadCount, 1);
  assert.equal(result.pagesFetched, 1);
  assert.equal(result.truncated, true);
  assert.equal(result.comments.length, 1);
});

test('commentThreads 일시 오류(400 processingFailure)는 재시도 후 성공한다', async () => {
  let calls = 0;
  const result = await fetchYouTubeVideoCommentsWithMeta({
    youtubeApiBase: 'https://youtube.test/youtube/v3',
    youtubeAdsMaxThreadPages: 1,
    youtubeTransientRetryBaseMs: 0,
  }, 'video-1', 'access', async () => {
    calls += 1;
    if (calls === 1) return jsonResponse({ error: { errors: [{ reason: 'processingFailure' }] } }, 400);
    return jsonResponse({
      pageInfo: { totalResults: 1 },
      items: [{ snippet: { totalReplyCount: 0, topLevelComment: {
        id: 'c1', snippet: { authorDisplayName: 'u', textOriginal: 't', publishedAt: '2026-09-05T00:00:00Z' },
      } } }],
    });
  });
  assert.equal(calls, 2, '일시 오류 1회 후 재시도해 성공');
  assert.equal(result.comments.length, 1);
});

test('commentsDisabled는 재시도 없이 빈 결과로 넘긴다', async () => {
  let calls = 0;
  const result = await fetchYouTubeVideoCommentsWithMeta({
    youtubeApiBase: 'https://youtube.test/youtube/v3',
    youtubeAdsMaxThreadPages: 3,
    youtubeTransientRetryBaseMs: 0,
  }, 'video-1', 'access', async () => {
    calls += 1;
    return jsonResponse({ error: { errors: [{ reason: 'commentsDisabled' }] } }, 403);
  });
  assert.equal(calls, 1, '확정 오류는 재시도하지 않는다');
  assert.deepEqual(result.comments, []);
});

test('일시 오류가 계속되면 재시도 소진 후 예외를 던진다(채널 degraded는 진짜 지속 실패에만)', async () => {
  let calls = 0;
  await assert.rejects(() => fetchYouTubeVideoCommentsWithMeta({
    youtubeApiBase: 'https://youtube.test/youtube/v3',
    youtubeAdsMaxThreadPages: 1,
    youtubeTransientRetryAttempts: 3,
    youtubeTransientRetryBaseMs: 0,
  }, 'video-1', 'access', async () => {
    calls += 1;
    return jsonResponse({ error: { errors: [{ reason: 'processingFailure' }] } }, 400);
  }), /commentThreads failed \(400\)/);
  assert.equal(calls, 3, '설정된 시도 횟수만큼만 재시도');
});

test('loadYouTubeAdsConfig separates Google Ads and channel-owner refresh tokens', () => {
  const config = loadYouTubeAdsConfig({
    SUPABASE_URL: 'https://db.test', SUPABASE_SERVICE_ROLE_KEY: 'db', SLACK_BOT_TOKEN: 'slack',
    GOOGLE_ADS_DEVELOPER_TOKEN: 'dev', GOOGLE_ADS_LOGIN_CUSTOMER_ID: '323-466-8229',
    GOOGLE_ADS_CLIENT_ID: 'client', GOOGLE_ADS_CLIENT_SECRET: 'secret',
    GOOGLE_ADS_REFRESH_TOKEN: 'ads', YOUTUBE_ADS_REFRESH_TOKEN: 'youtube',
    SLACK_ASSIGNEE_AWARENESS: 'U1', AD_CAMPAIGN_NAME_FILTER: '빙과',
  });
  assert.equal(config.googleAdsLoginCustomerId, '3234668229');
  assert.equal(config.googleAdsRefreshToken, 'ads');
  assert.equal(config.youtubeRefreshToken, 'youtube');
  assert.equal(config.youtubeAdsCampaignNameFilter, '빙과');
  assert.deepEqual(config.youtubeAdsTargetVideoIds, []);
  assert.equal(config.slackAssignees.awareness, 'U1');
  assert.equal(config.youtubeAdsAlertDelayMs, 0);
  assert.equal(config.youtubeAdsSlackRetries, 5);
  assert.equal(config.youtubeOwnerAutoHide, false);
});

test('ownerModerationConfigFromAds reuses only server credentials for post-alert auto-hide', () => {
  const owner = ownerModerationConfigFromAds({
    ...CFG, supabaseUrl: 'https://db.test', supabaseKey: 'db', slackBotToken: 'slack',
  });
  assert.equal(owner.dryRun, false);
  assert.equal(owner.singleAlert, false);
  assert.equal(owner.googleAdsClientId, 'client');
  assert.equal(owner.supabaseKey, 'db');
  assert.equal(owner.actor, 'youtube-auto-hide-owner-oauth');
});

test('retrySlackRateLimit retries only Slack rate-limit failures', async () => {
  let calls = 0;
  const sleeps = [];
  const result = await retrySlackRateLimit(async () => {
    calls += 1;
    if (calls < 3) throw new Error('Slack API: ratelimited');
    return { ok: true };
  }, { maxRetries: 4, retryDelayMs: 100, sleep: async (ms) => sleeps.push(ms) });
  assert.deepEqual(result, { ok: true });
  assert.equal(calls, 3);
  assert.deepEqual(sleeps, [100, 200]);

  await assert.rejects(
    retrySlackRateLimit(async () => { throw new Error('Slack API: invalid_auth'); }),
    /invalid_auth/,
  );
});

test('YouTube 인지광고 전수조회는 quota 60% 이후 API 수집 전에 연기된다', async () => {
  const summary = await runYouTubeAds({ ...CFG, dryRun: false }, async () => {
    throw new Error('광고 API를 호출하면 안 됨');
  }, Date.parse('2026-09-05T00:00:00Z'), {
    quotaUsage: async () => ({ total: 6000, limit: 10000, ratio: 0.6, byJob: [] }),
  });
  assert.equal(summary.skipped, 'quota-conservation');
});

test('fetchMatchingGoogleAdsCampaigns enforces the exact 빙과 substring locally', async () => {
  const fetchImpl = async () => jsonResponse([{ results: [
    { campaign: { id: '1', name: '[빙과] 인지', status: 'ENABLED', advertisingChannelType: 'VIDEO' } },
    { campaign: { id: '2', name: '[제과] 인지', status: 'ENABLED', advertisingChannelType: 'VIDEO' } },
  ] }]);
  const rows = await fetchMatchingGoogleAdsCampaigns(CFG, '815', 'token', fetchImpl);
  assert.deepEqual(rows.map((row) => row.id), ['1']);
});

test('buildYouTubeAdEntries discovers manager child, ad video, top comment and all replies', async () => {
  const calls = [];
  const fetchImpl = async (input, init = {}) => {
    const url = new URL(String(input));
    calls.push({ url, init });
    if (url.hostname === 'oauth2.googleapis.com') {
      const refresh = new URLSearchParams(String(init.body)).get('refresh_token');
      return jsonResponse({ access_token: refresh === 'ads-refresh' ? 'ads-access' : 'youtube-access' });
    }
    if (url.hostname === 'googleads.test') {
      const query = JSON.parse(init.body).query;
      if (query.includes('FROM customer_client')) {
        return jsonResponse([{ results: [
          { customerClient: { id: '8151438670', clientCustomer: 'customers/8151438670', manager: false, level: '1', status: 'ENABLED' } },
          { customerClient: { id: '3234668229', manager: true, level: '0', status: 'ENABLED' } },
        ] }]);
      }
      if (query.includes('FROM campaign ')) {
        return jsonResponse([{ results: [
          { campaign: { id: 'cp1', name: '[빙과] 파인트 인지', status: 'ENABLED', advertisingChannelType: 'VIDEO' } },
          { campaign: { id: 'cp2', name: '[전환] 기타', status: 'ENABLED', advertisingChannelType: 'VIDEO' } },
        ] }]);
      }
      if (query.includes('FROM ad_group_ad_asset_view')) {
        return jsonResponse([{ results: [{
          campaign: { id: 'cp1', name: '[빙과] 파인트 인지' },
          adGroupAd: { ad: { name: '[26.08]F_V_JD_인지_빙과_정요한' } },
          asset: { resourceName: 'customers/8151438670/assets/9', youtubeVideoAsset: { youtubeVideoId: 'abc123XYZ', youtubeVideoTitle: '광고영상' } },
        }] }]);
      }
      return jsonResponse([{ results: [] }]);
    }
    if (url.pathname.endsWith('/channels')) {
      return jsonResponse({ items: [{ id: 'channel-1', snippet: { title: '라라스윗' } }] });
    }
    if (url.pathname.endsWith('/videos')) {
      assert.equal(url.searchParams.get('id'), 'abc123XYZ');
      return jsonResponse({ items: [{
        id: 'abc123XYZ', snippet: { channelId: 'channel-1', channelTitle: '라라스윗', title: '쫀득바 광고', description: '' }, status: { privacyStatus: 'unlisted' },
      }] });
    }
    if (url.pathname.endsWith('/commentThreads')) {
      return jsonResponse({ items: [{
        id: 'thread1',
        snippet: {
          totalReplyCount: 2,
          topLevelComment: { id: 'top1', snippet: { authorChannelId: { value: 'UC_AUTHOR_1' }, authorDisplayName: 'u1', textOriginal: '별로', publishedAt: '2026-08-14T01:00:00Z' } },
        },
        replies: { comments: [{ id: 'reply1', snippet: { authorDisplayName: 'u2', textOriginal: '맞아', publishedAt: '2026-08-14T02:00:00Z', parentId: 'top1' } }] },
      }] });
    }
    if (url.pathname.endsWith('/comments')) {
      assert.equal(url.searchParams.get('parentId'), 'top1');
      return jsonResponse({ items: [
        { id: 'reply1', snippet: { authorDisplayName: 'u2', textOriginal: '맞아', publishedAt: '2026-08-14T02:00:00Z', parentId: 'top1' } },
        { id: 'reply2', snippet: { authorDisplayName: 'u3', textOriginal: '노맛', publishedAt: '2026-08-14T03:00:00Z', parentId: 'top1' } },
      ] });
    }
    throw new Error(`unexpected URL ${url}`);
  };

  const result = await buildYouTubeAdEntries(CFG, fetchImpl, Date.parse('2026-08-14T09:00:00Z'));
  assert.equal(result.customers, 1);
  assert.equal(result.campaigns, 1);
  assert.equal(result.assets, 1);
  assert.equal(result.videos, 1);
  assert.equal(result.comments, 3);
  assert.equal(result.namedAdVideos, 1);
  assert.equal(result.creatorAssignedVideos, 1);
  assert.equal(result.entries[0].target.source, 'youtube_ads');
  assert.equal(result.entries[0].target.postKey, 'yt:abc123XYZ');
  assert.equal(result.entries[0].target.productName, 'P');
  assert.equal(result.entries[0].target.adTitle, '[26.08]F_V_JD_인지_빙과_정요한');
  assert.equal(result.entries[0].target.campaignName, '[빙과] 파인트 인지');
  assert.deepEqual(result.entries[0].target.extraAssignees, ['U_VIDEO']);
  assert.deepEqual(result.entries[0].comments.map((comment) => comment.id), ['top1', 'reply1', 'reply2']);
  assert.equal(result.entries[0].comments[0].authorChannelId, 'UC_AUTHOR_1');
  assert.equal(result.entries[0].comments[0].authorDisplayName, 'u1');
  // 모든 광고 영상(브랜드 캠페인)은 소유채널 브랜드 적대 확대 정책([소유채널] 프롬프트) 대상.
  assert.equal(result.entries[0].target.ownedChannelBrandHostilityScope, true);
  // 기본값(YOUTUBE_ADS_BYPASS_CACHE 미설정)에서는 분류 캐시를 우회하지 않는다.
  assert.equal(result.entries[0].target.bypassClassificationCache, false);
  assert.equal(calls.filter((call) => call.url.hostname === 'oauth2.googleapis.com').length, 2);
});

test('Google Ads campaign videos remain collectible when the ad upload channel differs', async () => {
  const config = { ...CFG, googleAdsCustomerIds: ['8151438670'] };
  const fetchImpl = async (input, init = {}) => {
    const url = new URL(String(input));
    if (url.hostname === 'oauth2.googleapis.com') return jsonResponse({ access_token: 'access' });
    if (url.hostname === 'googleads.test') {
      const query = JSON.parse(init.body).query;
      if (query.includes('FROM campaign ')) return jsonResponse([{ results: [{ campaign: { id: 'cp1', name: '[빙과] 인지', status: 'ENABLED' } }] }]);
      if (query.includes('FROM ad_group_ad_asset_view')) return jsonResponse([{ results: [{ campaign: { id: 'cp1', name: '[빙과] 인지' }, asset: { youtubeVideoAsset: { youtubeVideoId: 'foreign1' } } }] }]);
      return jsonResponse([{ results: [] }]);
    }
    if (url.pathname.endsWith('/channels')) return jsonResponse({ items: [{ id: 'channel-1', snippet: { title: '라라스윗' } }] });
    if (url.pathname.endsWith('/videos')) return jsonResponse({ items: [{ id: 'foreign1', snippet: { channelId: 'other-channel', channelTitle: 'Google Ads 영상', title: '광고 영상' } }] });
    if (url.pathname.endsWith('/commentThreads')) return jsonResponse({ items: [{
      id: 'thread1',
      snippet: {
        totalReplyCount: 0,
        topLevelComment: { id: 'top1', snippet: { authorDisplayName: 'u1', textOriginal: '별로', publishedAt: '2026-08-14T01:00:00Z' } },
      },
    }] });
    throw new Error(`unexpected URL ${url}`);
  };
  const result = await buildYouTubeAdEntries(config, fetchImpl, Date.parse('2026-08-14T09:00:00Z'));
  assert.equal(result.videos, 1);
  assert.equal(result.ownedVideos, 0);
  assert.equal(result.externalVideos, 1);
  assert.equal(result.entries.length, 1);
  assert.equal(result.entries[0].target.isManagedAccount, false);
  // 광고 업로드 채널이 OAuth 주채널과 달라 isOwnedChannel=false여도, 브랜드 광고이므로 확대 정책 대상.
  assert.equal(result.entries[0].target.ownedChannelBrandHostilityScope, true);
});

test('inYouTubeAdsWindow and daily ledger key follow the shared resilient morning policy', () => {
  const kst8 = Date.parse('2026-08-14T23:10:00Z');
  const kst12 = Date.parse('2026-08-15T03:10:00Z');
  assert.equal(inYouTubeAdsWindow(kst8, {}), true);
  assert.equal(inYouTubeAdsWindow(kst12, {}), false);
  assert.equal(inYouTubeAdsWindow(kst12, { YOUTUBE_ADS_FORCE: 'true' }), true);
  assert.equal(youtubeDailyRunKey(CFG, Date.parse('2026-08-13T23:10:00Z')), 'daily:youtube-ads:3234668229:2026-08-14');
});

test('hasYouTubeAdsRunToday skips only when the daily success row exists and fails open', async () => {
  const now = Date.parse('2026-08-13T23:10:00Z');
  const config = { ...CFG, supabaseUrl: 'https://db.test', supabaseKey: 'key' };
  const found = await hasYouTubeAdsRunToday(config, now, async () => jsonResponse([{ run_key: youtubeDailyRunKey(config, now) }]));
  assert.equal(found, true);
  assert.equal(await hasYouTubeAdsRunToday(config, now, async () => jsonResponse({}, 500)), false);
});

// 11-05 quota 절감: 인지광고 영상 996개를 매일 전부 읽었고(하루 ~1,100 unit) 14일 안 댓글은 75개 영상뿐이었다.
// 댓글 0개이거나 지난번과 댓글 수가 같은 영상은 댓글을 다시 읽지 않는다.
test('인지광고: 댓글 0개·댓글 수 변화 없는 영상은 commentThreads를 부르지 않고, 바뀐 영상만 읽어 원장 키를 돌려준다', async () => {
  const threadReads = [];
  const fetchImpl = async (input, init = {}) => {
    const url = new URL(String(input));
    if (url.hostname === 'oauth2.googleapis.com') return jsonResponse({ access_token: 'tok' });
    if (url.hostname === 'googleads.test') {
      const query = JSON.parse(init.body).query;
      if (query.includes('FROM customer_client')) return jsonResponse([{ results: [{ customerClient: { id: '815', clientCustomer: 'customers/815', manager: false, level: '1', status: 'ENABLED' } }] }]);
      if (query.includes('FROM campaign ')) return jsonResponse([{ results: [{ campaign: { id: 'cp1', name: '[빙과] 인지', status: 'ENABLED', advertisingChannelType: 'VIDEO' } }] }]);
      if (query.includes('FROM ad_group_ad_asset_view')) {
        return jsonResponse([{ results: ['v0', 'v1', 'v2'].map((id) => ({
          campaign: { id: 'cp1', name: '[빙과] 인지' }, adGroupAd: { ad: { name: `[26.11]F_V_JD_인지_${id}` } },
          asset: { resourceName: `customers/815/assets/${id}`, youtubeVideoAsset: { youtubeVideoId: id, youtubeVideoTitle: id } },
        })) }]);
      }
      return jsonResponse([{ results: [] }]);
    }
    if (url.hostname === 'db.test') {
      // 원장: v1은 지난번에도 댓글 5개였다.
      if (!init.method) return jsonResponse([{ run_key: 'yt-ad-count:v1:5' }]);
      return jsonResponse(null, 201);
    }
    if (url.pathname.endsWith('/channels')) return jsonResponse({ items: [{ id: 'channel-1', snippet: { title: '라라스윗' } }] });
    if (url.pathname.endsWith('/videos')) {
      return jsonResponse({ items: [
        { id: 'v0', snippet: { channelId: 'channel-1', title: 'v0' }, statistics: { commentCount: '0' } },
        { id: 'v1', snippet: { channelId: 'channel-1', title: 'v1' }, statistics: { commentCount: '5' } },
        { id: 'v2', snippet: { channelId: 'channel-1', title: 'v2' }, statistics: { commentCount: '3' } },
      ] });
    }
    if (url.pathname.endsWith('/commentThreads')) {
      threadReads.push(url.searchParams.get('videoId'));
      return jsonResponse({ items: [{ id: 't', snippet: { totalReplyCount: 0, topLevelComment: { id: 'c1', snippet: { textOriginal: '별로', publishedAt: '2026-11-05T00:00:00Z' } } } }] });
    }
    throw new Error(`unexpected URL ${url}`);
  };
  const result = await buildYouTubeAdEntries({ ...CFG, supabaseUrl: 'https://db.test', supabaseKey: 'k' }, fetchImpl, Date.parse('2026-11-05T01:00:00Z'));
  assert.deepEqual(threadReads, ['v2'], '바뀐 영상만 읽는다');
  assert.equal(result.skippedNoComments, 1);
  assert.equal(result.skippedUnchanged, 1);
  assert.deepEqual(result.countKeys, [{ videoId: 'v2', key: 'yt-ad-count:v2:3' }]);
});

// 12-21: 댓글 수가 바뀐 영상을 다시 읽을 때 출시일(08-14) 이후 댓글을 전부 다시 판정해, 캐시(90일)가
// 지워진 8~9월 댓글 352건이 한꺼번에 알림·자동 숨김됐다. 출시일과 lookback 중 늦은 쪽부터만 봐야 한다.
function oldAndNewCommentFetch() {
  return async (input, init = {}) => {
    const url = new URL(String(input));
    if (url.hostname === 'oauth2.googleapis.com') return jsonResponse({ access_token: 'tok' });
    if (url.hostname === 'googleads.test') {
      const query = JSON.parse(init.body).query;
      if (query.includes('FROM customer_client')) return jsonResponse([{ results: [{ customerClient: { id: '815', clientCustomer: 'customers/815', manager: false, level: '1', status: 'ENABLED' } }] }]);
      if (query.includes('FROM campaign ')) return jsonResponse([{ results: [{ campaign: { id: 'cp1', name: '[빙과] 인지', status: 'ENABLED', advertisingChannelType: 'VIDEO' } }] }]);
      if (query.includes('FROM ad_group_ad_asset_view')) return jsonResponse([{ results: [{ campaign: { id: 'cp1', name: '[빙과] 인지' }, adGroupAd: { ad: { name: 'a' } }, asset: { resourceName: 'r', youtubeVideoAsset: { youtubeVideoId: 'v1', youtubeVideoTitle: 'v1' } } }] }]);
      return jsonResponse([{ results: [] }]);
    }
    if (url.pathname.endsWith('/channels')) return jsonResponse({ items: [{ id: 'channel-1', snippet: { title: '라라스윗' } }] });
    if (url.pathname.endsWith('/videos')) return jsonResponse({ items: [{ id: 'v1', snippet: { channelId: 'channel-1', title: 'v1' }, statistics: { commentCount: '2' } }] });
    if (url.pathname.endsWith('/commentThreads')) {
      return jsonResponse({ items: [
        { id: 't-new', snippet: { totalReplyCount: 0, topLevelComment: { id: 'c-new', snippet: { textOriginal: '별로', publishedAt: '2026-12-20T00:00:00Z' } } } },
        { id: 't-old', snippet: { totalReplyCount: 0, topLevelComment: { id: 'c-old', snippet: { textOriginal: '광고 그만', publishedAt: '2026-10-01T00:00:00Z' } } } },
      ] });
    }
    throw new Error(`unexpected URL ${url}`);
  };
}

test('인지광고: 출시일(ALERT_AFTER)이 오래돼도 lookback보다 옛 댓글은 다시 판정하지 않는다', async () => {
  const now = Date.parse('2026-12-21T01:00:00Z');
  const result = await buildYouTubeAdEntries({ ...CFG, youtubeAdsAlertAfter: '2026-08-14T09:34:17Z' }, oldAndNewCommentFetch(), now);
  assert.deepEqual(result.entries.flatMap((entry) => entry.comments.map((comment) => comment.id)), ['c-new']);
  assert.equal(result.comments, 1);
});

test('인지광고: 출시일이 lookback보다 늦으면 출시일 이전 댓글은 계속 제외한다', async () => {
  const now = Date.parse('2026-12-21T01:00:00Z');
  const result = await buildYouTubeAdEntries({ ...CFG, youtubeAdsAlertAfter: '2026-12-20T12:00:00Z' }, oldAndNewCommentFetch(), now);
  assert.deepEqual(result.entries.flatMap((entry) => entry.comments.map((comment) => comment.id)), []);
});

test('인지광고 백필: ALERT_AFTER를 비우고 lookback을 늘리면 그만큼 옛 댓글까지 읽는다', async () => {
  const now = Date.parse('2026-12-21T01:00:00Z');
  const result = await buildYouTubeAdEntries({ ...CFG, youtubeAdsAlertAfter: '', youtubeAdsLookbackDays: 90 }, oldAndNewCommentFetch(), now);
  assert.deepEqual(result.entries.flatMap((entry) => entry.comments.map((comment) => comment.id)).sort(), ['c-new', 'c-old']);
});

test('인지광고: 원장 조회가 실패하면 예전처럼 댓글 있는 영상을 전부 읽는다(fail-open)', async () => {
  const threadReads = [];
  const fetchImpl = async (input, init = {}) => {
    const url = new URL(String(input));
    if (url.hostname === 'db.test') throw new Error('db down');
    if (url.hostname === 'oauth2.googleapis.com') return jsonResponse({ access_token: 'tok' });
    if (url.hostname === 'googleads.test') {
      const query = JSON.parse(init.body).query;
      if (query.includes('FROM customer_client')) return jsonResponse([{ results: [{ customerClient: { id: '815', clientCustomer: 'customers/815', manager: false, level: '1', status: 'ENABLED' } }] }]);
      if (query.includes('FROM campaign ')) return jsonResponse([{ results: [{ campaign: { id: 'cp1', name: '[빙과] 인지', status: 'ENABLED', advertisingChannelType: 'VIDEO' } }] }]);
      if (query.includes('FROM ad_group_ad_asset_view')) return jsonResponse([{ results: [{ campaign: { id: 'cp1', name: '[빙과] 인지' }, adGroupAd: { ad: { name: 'a' } }, asset: { resourceName: 'r', youtubeVideoAsset: { youtubeVideoId: 'v1', youtubeVideoTitle: 'v1' } } }] }]);
      return jsonResponse([{ results: [] }]);
    }
    if (url.pathname.endsWith('/channels')) return jsonResponse({ items: [{ id: 'channel-1', snippet: { title: '라라스윗' } }] });
    if (url.pathname.endsWith('/videos')) return jsonResponse({ items: [{ id: 'v1', snippet: { channelId: 'channel-1', title: 'v1' }, statistics: { commentCount: '5' } }] });
    if (url.pathname.endsWith('/commentThreads')) { threadReads.push(url.searchParams.get('videoId')); return jsonResponse({ items: [] }); }
    throw new Error(`unexpected URL ${url}`);
  };
  await buildYouTubeAdEntries({ ...CFG, supabaseUrl: 'https://db.test', supabaseKey: 'k' }, fetchImpl, Date.parse('2026-11-05T01:00:00Z'));
  assert.deepEqual(threadReads, ['v1']);
});
