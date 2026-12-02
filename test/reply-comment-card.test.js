import test from 'node:test';
import assert from 'node:assert/strict';
import { attachReplyParents, normalizeDataset } from '../src/normalize.js';
import { buildAlertBlocks } from '../src/slack.js';

// 12-02 실제 사례: 위성 틱톡 @issuebox_ 사진 게시물의 부정 답글이 쿠팡 파트너스 고정댓글 아래 숨어 있었다.
// 카드엔 게시물 링크뿐이라 담당자가 "게시물에 그 댓글이 없다"고 헤맸다(Claude도 답글을 안 펼쳐 오진).
const items = [
  { cid: '7669900000000000001', text: '이 포스팅은 쿠팡 파트너스 활동의 일환으로…', uniqueId: 'issuebox_', repliesToId: null,
    videoWebUrl: 'https://www.tiktok.com/@issuebox_/photo/7669759063613295890' },
  { cid: '7712744373024621320', text: '부정 답글', uniqueId: 'aangbutter', repliesToId: '7669900000000000001',
    videoWebUrl: 'https://www.tiktok.com/@issuebox_/photo/7669759063613295890' },
  { cid: '7712744373024621399', text: '원댓글이 수집 범위 밖인 답글', uniqueId: 'someone', repliesToId: '7000000000000000000',
    videoWebUrl: 'https://www.tiktok.com/@issuebox_/photo/7669759063613295890' },
];

test('TikTok repliesToId로 답글을 식별하고 같은 묶음의 원댓글 작성자·내용을 붙인다', () => {
  const comments = attachReplyParents(normalizeDataset('tiktok', items, ''));
  assert.equal(comments[0].parentId, undefined, '최상위 댓글(repliesToId null)은 답글 아님');
  assert.equal(comments[1].parentId, '7669900000000000001');
  assert.equal(comments[1].parentUsername, 'issuebox_');
  assert.match(comments[1].parentText, /쿠팡 파트너스/);
  assert.equal(comments[2].parentId, '7000000000000000000');
  assert.equal(comments[2].parentUsername, undefined);
});

test('답글 카드는 어느 댓글 아래인지 적고, 최상위 댓글 카드엔 아무것도 추가하지 않는다', () => {
  const [top, reply, orphan] = attachReplyParents(normalizeDataset('tiktok', items, ''));
  const target = { url: 'https://www.tiktok.com/@issuebox_/photo/7669759063613295890', channelCategory: '위성채널', productName: 'JD멜', channelName: '이슈박스(틱톡)' };
  const texts = (comment) => buildAlertBlocks(target, { ...comment, risk: {} }, undefined, {})
    .flatMap((b) => [b.text?.text, ...(b.elements || []).map((e) => e.text)]).filter(Boolean).join('\n');
  assert.doesNotMatch(texts(top), /답글/);
  assert.match(texts(reply), /↳ \*답글\(대댓글\)\* — \*issuebox_\* 님 댓글 「이 포스팅은 쿠팡 파트너스/);
  assert.match(texts(orphan), /↳ \*답글\(대댓글\)\* — 원댓글 아래 '답글 보기'를 펼쳐야 보입니다/);
});

test('12-02 인스타 답글: 부모 댓글 안의 replies 배열을 펼쳐 별도 댓글로 판정한다(부모 ID·게시물 URL 상속)', () => {
  const comments = attachReplyParents(normalizeDataset('instagram', [{
    id: '18000000000000001', text: '맛있어요', ownerUsername: 'parent_user', postUrl: 'https://www.instagram.com/p/ABC123/',
    replies: [{ id: '18000000000000002', text: '이거 별로던데', ownerUsername: 'reply_user' }],
  }], ''));
  assert.equal(comments.length, 2);
  assert.equal(comments[1].id, '18000000000000002');
  assert.equal(comments[1].parentId, '18000000000000001');
  assert.equal(comments[1].url, 'https://www.instagram.com/p/ABC123/');
  assert.equal(comments[1].parentUsername, 'parent_user');
  // 답글이 따로 오는 액터(틱톡)는 그대로 — 중복 생성 없음.
  assert.equal(normalizeDataset('tiktok', items, '').length, items.length);
});
