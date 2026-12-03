import { runActor } from './apify.js';
import { extractPostKey } from './delta.js';
import { isAdCommentSource } from './routing.js';

// 리마인드(하루 3회 묶음 알림) 전에 댓글이 아직 공개로 남아 있는지 확인한다(12-03 사용자 요청).
// 계기: 크봉이 배너(ufo__red) 댓글 2개가 작성자/운영 쪽에서 이미 지워졌는데 묶음 알림이 그대로 나가
// 담당자가 "댓글 확인이 안 된다"며 헤맸다.
//
// 판정은 보수적으로 한다. '없다'는 게시물의 댓글 목록을 끝까지 받았을 때만 내린다.
//   - present: 받은 목록에 댓글 ID가 있다.
//   - gone: 목록을 끝까지 받았는데(상한 미만) 없다, 또는 인스타가 '댓글 없음/비공개' 응답.
//   - unknown: 목록이 상한에 걸려 잘렸거나, 수집 실패, 지원 안 하는 플랫폼·광고 댓글 → 지금처럼 리마인드.
// 비용: 게시물당 최대 PRESENCE_LIMIT개 댓글(인스타 $0.0023/개, 틱톡 $0.001/개). 묶음 알림 대상 게시물만.

export const PRESENCE_LIMIT = 50;
const TIKTOK_REPLY_LIMIT = 50;
const IG_EMPTY_ERRORS = /empty or private data/i;

function clean(value) { return String(value ?? '').trim(); }

export function presenceConfig(env = process.env) {
  const token = clean(env.APIFY_API_TOKEN);
  if (!token) return null;
  return {
    apifyApiToken: token,
    runTimeoutMs: Math.max(60_000, Number(env.APIFY_RUN_TIMEOUT_MS || 600_000)),
    pollIntervalMs: 5_000,
    maxPostsPerPlatform: Math.max(1, Number(env.COMMENT_PRESENCE_MAX_POSTS || 40)),
    actors: {
      instagram: {
        id: clean(env.APIFY_INSTAGRAM_ACTOR_ID) || 'apify~instagram-comment-scraper',
        // 평소 수집에서 includeNestedComments:true는 결과가 거의 비어 돌아왔다(12-03) → false 고정.
        input: { resultsLimit: PRESENCE_LIMIT, includeNestedComments: false },
      },
      tiktok: {
        id: clean(env.APIFY_TIKTOK_ACTOR_ID) || 'clockworks~tiktok-comments-scraper',
        input: { commentsPerPost: PRESENCE_LIMIT, maxRepliesPerComment: TIKTOK_REPLY_LIMIT },
      },
    },
  };
}

function eligible(row) {
  const platform = clean(row.platform).toLowerCase();
  if (platform !== 'instagram' && platform !== 'tiktok') return false;
  if (isAdCommentSource({ source: row.source })) return false; // 광고 댓글은 광고 API 쪽 상태가 정본
  return Boolean(clean(row.comment_id) && extractPostKey(row.post_url));
}

function canonicalPostUrl(url) {
  const key = extractPostKey(url);
  if (!key) return '';
  if (key.startsWith('ig:')) return `https://www.instagram.com/p/${key.slice(3)}/`;
  // 틱톡은 계정 경로가 필요하므로 쿼리만 떼고 원본을 쓴다.
  return clean(url).split('?')[0];
}

function itemPostKey(platform, item) {
  const url = platform === 'instagram'
    ? (item.postUrl || item.inputUrl || item.url || '')
    : (item.videoWebUrl || item.submittedVideoUrl || item.input || item.inputUrl || item.url || '');
  return extractPostKey(url);
}

// 받은 항목으로 게시물별 '목록을 끝까지 받았는지'와 댓글 ID 집합을 만든다.
export function summarizePresenceItems(platform, items) {
  const posts = new Map();
  const post = (key) => {
    if (!posts.has(key)) posts.set(key, { ids: new Set(), top: 0, replies: new Map(), declared: new Map(), emptyOrPrivate: false, error: false });
    return posts.get(key);
  };
  for (const item of items || []) {
    const key = itemPostKey(platform, item);
    if (!key) continue;
    const p = post(key);
    if (item.error || item.errorDescription) {
      if (platform === 'instagram' && IG_EMPTY_ERRORS.test(clean(item.errorDescription || item.error))) p.emptyOrPrivate = true;
      else p.error = true;
      continue;
    }
    const id = clean(item.id || item.cid || item.commentId);
    if (!id) continue;
    p.ids.add(id);
    const parent = clean(item.repliesToId || item.replyToId || item.parentId);
    if (parent) {
      p.replies.set(parent, (p.replies.get(parent) || 0) + 1);
    } else {
      p.top += 1;
      const declared = Number(item.replyCommentTotal ?? 0);
      if (declared > 0) p.declared.set(id, declared);
    }
  }
  for (const p of posts.values()) {
    let complete = !p.error && p.top < PRESENCE_LIMIT;
    if (complete && platform === 'tiktok') {
      // 답글도 끝까지 받았는지: 원댓글마다 선언된 답글 수만큼 받아야 한다(상한 넘으면 미확정).
      for (const [id, declared] of p.declared) {
        if (declared > TIKTOK_REPLY_LIMIT || (p.replies.get(id) || 0) < declared) { complete = false; break; }
      }
    }
    p.complete = complete;
  }
  return posts;
}

export function presenceVerdict(row, posts) {
  const p = posts.get(extractPostKey(row.post_url));
  if (!p) return { state: 'unknown', reason: 'post_not_returned' };
  const id = clean(row.comment_id);
  if (p.ids.has(id)) return { state: 'present', reason: 'found' };
  if (p.emptyOrPrivate && !p.ids.size) return { state: 'gone', reason: 'post_has_no_public_comments' };
  if (p.complete) return { state: 'gone', reason: 'not_in_full_comment_list' };
  return { state: 'unknown', reason: p.error ? 'actor_error' : 'comment_list_truncated' };
}

// rows → Map(row.id → {state, reason}), 그리고 사용한 댓글 수(비용 추정용).
export async function checkCommentPresence(rows, config, fetchImpl = fetch, runner = runActor) {
  const result = new Map();
  const usage = { instagram: 0, tiktok: 0 };
  if (!config) return { verdicts: result, usage, skipped: 'no_apify_token' };
  const byPlatform = new Map();
  for (const row of rows) {
    if (!eligible(row)) { result.set(row.id, { state: 'unknown', reason: 'unsupported' }); continue; }
    const platform = clean(row.platform).toLowerCase();
    if (!byPlatform.has(platform)) byPlatform.set(platform, new Map());
    const urls = byPlatform.get(platform);
    const key = extractPostKey(row.post_url);
    if (!urls.has(key)) urls.set(key, canonicalPostUrl(row.post_url));
  }
  for (const [platform, urls] of byPlatform) {
    const targets = [...urls.values()].slice(0, config.maxPostsPerPlatform).map((url) => ({ url }));
    let posts = new Map();
    try {
      const items = await runner(config, platform, targets, fetchImpl);
      usage[platform] += (items || []).filter((item) => !item?.error && !item?.errorDescription).length;
      posts = summarizePresenceItems(platform, items);
    } catch (error) {
      console.error(`[comment-presence] ${platform} 확인 실패 → 해당 건은 그대로 리마인드: ${error.message}`);
    }
    for (const row of rows) {
      if (result.has(row.id) || clean(row.platform).toLowerCase() !== platform) continue;
      result.set(row.id, presenceVerdict(row, posts));
    }
  }
  return { verdicts: result, usage };
}
