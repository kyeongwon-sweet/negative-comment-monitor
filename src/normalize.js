function first(item, keys) {
  for (const key of keys) {
    const value = item?.[key];
    if (value !== undefined && value !== null && String(value).trim()) return value;
  }
  return '';
}

export function normalizeComment(platform, item, fallbackUrl) {
  const text = String(first(item, ['text', 'commentText', 'comment', 'content', 'message'])).trim();
  if (!text) return null;

  const normalized = {
    id: String(first(item, ['id', 'commentId', 'cid', 'comment_id'])).trim(),
    platform,
    url: String(first(item, ['postUrl', 'post_url', 'video_url', 'videoUrl', 'videoWebUrl', 'submittedVideoUrl', 'pageUrl', 'source_url', 'inputUrl', 'input', 'url']) || fallbackUrl).trim(),
    username: String(first(item, ['username', 'ownerUsername', 'author_name', 'authorName', 'uniqueId']) || item?.author?.userName || item?.author?.username || '').trim(),
    text,
    timestamp: String(first(item, ['timestamp', 'createdAt', 'createTime', 'published_at', 'publishedAt', 'date'])).trim(),
    likeCount: Number(first(item, ['likesCount', 'like_count', 'likeCount', 'likes', 'diggCount']) || 0),
  };
  // 답글(대댓글)이면 원댓글 ID. TikTok 댓글 액터는 repliesToId(최상위는 null)로 준다.
  // 12-02: 위성 틱톡 답글이 쿠팡 파트너스 고정댓글 아래 숨어 담당자가 "게시물에 댓글이 없다"고 헤맸다.
  const parentId = String(first(item, ['conversationId', 'inReplyToId', 'parentId', 'repliesToId', 'replyToId', 'reply_to_id', 'parentCommentId'])).trim();
  if (parentId) normalized.parentId = parentId;
  return normalized;
}

// 같은 게시물 댓글 묶음 안에서 답글의 원댓글을 찾아 작성자·내용을 붙인다(카드에 "어느 댓글 아래"인지 표시).
// 원댓글이 묶음에 없으면(수집 범위 밖) 답글 표시만 하고 원댓글 정보는 비운다.
export function attachReplyParents(comments) {
  const byId = new Map(comments.filter((c) => c?.id).map((c) => [String(c.id), c]));
  for (const comment of comments) {
    if (!comment?.parentId) continue;
    const parent = byId.get(String(comment.parentId));
    if (parent) {
      comment.parentUsername = parent.username || '';
      comment.parentText = parent.text || '';
    }
  }
  return comments;
}

// 액터가 답글을 부모 댓글 안의 배열(replies·childComments)로 주는 경우 펼쳐서 별도 댓글로 만든다.
// 답글에는 부모 ID와 부모의 게시물 URL을 채운다(답글 항목엔 게시물 URL이 없을 수 있음).
// 12-02 사용자: "댓글 확인할 때 대댓글, 답글도 같이 확인해" → 인스타 평소 수집에도 답글 포함.
const POST_URL_KEYS = ['postUrl', 'post_url', 'video_url', 'videoUrl', 'videoWebUrl', 'submittedVideoUrl', 'pageUrl', 'source_url', 'inputUrl', 'input', 'url'];
function flattenReplies(items) {
  const out = [];
  for (const item of items || []) {
    out.push(item);
    const nested = [item?.replies, item?.childComments].find(Array.isArray) || [];
    if (!nested.length) continue;
    const parentId = String(first(item, ['id', 'commentId', 'cid', 'comment_id'])).trim();
    const postUrl = first(item, POST_URL_KEYS);
    for (const reply of nested) {
      if (!reply || typeof reply !== 'object') continue;
      out.push({
        ...(postUrl && !first(reply, POST_URL_KEYS) ? { postUrl } : {}),
        ...reply,
        ...(parentId && !first(reply, ['conversationId', 'inReplyToId', 'parentId', 'repliesToId', 'replyToId', 'reply_to_id', 'parentCommentId']) ? { parentId } : {}),
      });
    }
  }
  return out;
}

export function normalizeDataset(platform, items, fallbackUrl) {
  return flattenReplies(items).map((item) => normalizeComment(platform, item, fallbackUrl)).filter(Boolean);
}

// 캠페인명 필터: 콤마 구분 다중 키워드 중 하나라도 이름에 포함되면 매칭.
// 플랫폼별 캠페인 명명 차이(실측: 틱톡=빙과, 유튜브=쫀득바)를 한 변수(AD_CAMPAIGN_NAME_FILTER)로 흡수.
// 빈 필터 = 전체 허용(기존 동작 보존).
export function campaignNameMatchesFilter(name, filter) {
  const keywords = String(filter || '').split(',').map((k) => k.trim()).filter(Boolean);
  if (!keywords.length) return true;
  const hay = String(name || '');
  return keywords.some((k) => hay.includes(k));
}
