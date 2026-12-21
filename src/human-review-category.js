// 사람이 보고 정하는 댓글 분류(2026-12-21 사용자 결정: "사람이 보고 판단하게 해").
// 광고 댓글에서 다른 브랜드 이름만 나오고 라라스윗·광고 제품을 깎아내리지 않는 댓글(예: '올 때 메로나')은
// 봇이 숨기지 않는다. 알림 카드로 담당자에게 보여 주고, 담당자가 [숨김]·[무시]로 정한다.
// 다른 브랜드를 들어 우리 제품을 깎아내리는 댓글은 예전처럼 '경쟁품 비교' 부정이라 봇이 숨긴다.
export const OTHER_BRAND_MENTION_CATEGORY = '타 브랜드 언급';

const HUMAN_REVIEW_ONLY_CATEGORIES = new Set([OTHER_BRAND_MENTION_CATEGORY.replace(/\s+/g, '')]);

export function isHumanReviewOnlyCategory(category) {
  return HUMAN_REVIEW_ONLY_CATEGORIES.has(String(category || '').replace(/\s+/g, ''));
}
