import { createHmac, timingSafeEqual } from 'node:crypto';
import { isHumanReviewOnlyCategory } from './human-review-category.js';
import { isManagedChannel, isAdCommentSource } from './routing.js';
import { canRequestAutomaticHide, isSponsorshipTarget } from './moderation-state.js';
import { isKbongText } from './kbong.js';

const DEFAULT_COMPLETED_THREAD_EMOJI = '\uC644\uB8CC\uB290\uB08C\uD45C';
const managedActions = [['숨김', 'hide', 'danger'], ['승인', 'approve', 'primary'], ['보류', 'hold'], ['숨김해제', 'unhide']];
const externalActions = [['✅ 완료', 'complete', 'primary'], ['🙈 무시', 'ignore']];
const metaAdActions = [['숨김', 'hide', 'danger'], ['🙈 무시', 'ignore']];
const tiktokAdActions = [['숨김', 'hide', 'danger'], ['숨김해제', 'unhide'], ['🙈 무시', 'ignore']];
// 봇이 숨길 수 없는 소유·위성 지면(틱톡 유기 등). 담당자가 플랫폼에서 직접 지웠거나 이미 없으면
// [✅ 완료]로 닫는다(12-02: 버튼이 없어 처리하고도 닫을 방법이 없었고 리마인드가 계속 왔다).
const manualHideActions = [['수동 숨김 필요', 'manual_hide_required', 'danger'], ['✅ 완료', 'complete', 'primary'], ['보류', 'hold'], ['🙈 무시', 'ignore']];

function wait(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function retryAfterMs(response, attempt, fallbackMs) {
  const seconds = Number(response?.headers?.get?.('retry-after'));
  if (Number.isFinite(seconds) && seconds >= 0) return seconds * 1000;
  return fallbackMs * (attempt + 1);
}

// Slack은 HTTP 429뿐 아니라 HTTP 200 + { ok:false, error:'ratelimited' }도 반환한다.
// 과부하 권고처럼 보조 메시지가 순간 버스트 뒤에 붙는 경로도 유실되지 않도록
// Retry-After를 우선 존중하고, 헤더가 없으면 짧은 선형 백오프로 재시도한다.
export async function postSlackMessageWithRetry(
  config,
  body,
  fetchImpl = fetch,
  { maxRetries = 5, fallbackDelayMs = 1100, sleep = wait } = {},
) {
  let lastError = 'unknown_error';
  for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
    const response = await fetchImpl('https://slack.com/api/chat.postMessage', {
      method: 'POST',
      headers: { authorization: `Bearer ${config.slackBotToken}`, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    const payload = await response.json().catch(() => ({}));
    if (payload.ok) return payload;
    lastError = payload.error || `http_${response.status || 'unknown'}`;
    const rateLimited = response.status === 429 || lastError === 'ratelimited';
    if (!rateLimited || attempt === maxRetries) throw new Error(`Slack API: ${lastError}`);
    await sleep(retryAfterMs(response, attempt, fallbackDelayMs));
  }
  throw new Error(`Slack API: ${lastError}`);
}

function button([text, actionId, style], value) {
  return { type: 'button', text: { type: 'plain_text', text }, action_id: actionId, value, ...(style ? { style } : {}) };
}

export function actionDefinitions(target, managedCategories) {
  // 협찬은 source 값이 광고로 섞여 들어와도 제3자 계정이므로 자동 숨김을 제공하지 않는다.
  if (isSponsorshipTarget(target)) return externalActions;
  // 광고(메타·틱톡·유튜브) 댓글은 플랫폼 API로 숨김 가능 → [숨김]/[무시].
  // YouTube는 Vercel이 검증된 channel+ts만 Actions에 전달하고, 소유자 OAuth로 비동기 숨김한다.
  if (target?.source === 'tiktok_ads') return tiktokAdActions;
  if (['meta_ads', 'youtube_ads'].includes(target?.source)) return metaAdActions;
  if (isManagedChannel(target, managedCategories)) {
    return canRequestAutomaticHide(target, managedCategories) ? managedActions : manualHideActions;
  }
  return externalActions;
}

export function assigneeForChannelCategory(channelCategory, assignees = {}) {
  const category = String(channelCategory || '').trim().toLowerCase();
  if (category.includes('위성채널')) return assignees.satellite || '';
  if (category.includes('바이럴') && category.includes('배너')) return assignees.viralBanner || '';
  if ((category.includes('바이럴') && category.includes('영상')) || category.includes('온드미디어')) {
    return assignees.viralVideoOwned || '';
  }
  if (category.includes('협찬')) return assignees.sponsorship || '';
  return assignees.other || '';
}

// 상품 코드(sponsored_posts.product_name)로 상품군 판정.
//   - 'jd 들어간 상품'(JD멜/JD망/JD혼=쫀득바) → 'jd'
//   - 'p로 시작하는 상품'(P혼/P망=파인트) → 'p'
//   - 'JG/제과/블트하'(블루베리 트리플 하트 등 제과) → 'jg'
//   - 그 외(듬뿍바 DB·C·ZB·BA 등) → 'other'(기존 카테고리 담당자 유지)
export function productGroup(productName) {
  const p = String(productName || '').trim().toLowerCase();
  if (!p) return 'other';
  // 'P바치'는 'p'로 시작하지만 파인트와 별개 상품군 → 파인트 판정보다 먼저 잡는다.
  // 크봉(크런치봉봉): 크봉·봉봉·BB바/말/초가 들어 있으면 무조건 크봉(11-25 사용자 지정). 다른 상품군보다 먼저.
  if (p.startsWith('bb') || isKbongText(p)) return 'bb';
  if (p === 'p바치') return 'pbachi';
  if (p.startsWith('jg') || p.includes('제과') || p.includes('블트하')) return 'jg';
  if (p.includes('jd')) return 'jd';
  if (p.startsWith('p')) return 'p';
  return 'other';
}

// 광고 이름 마지막 '_' 뒤 이름 = 영상 담당자. 매핑(이름→Slack ID)에서 변환, 없으면 ''.
// 예(메타): "[26.07]F_V_JD멜_..._260731_빙과_정요한" → 정요한 → <@ID>
// ⚠️ 틱톡은 광고명 끝에 고유 해시가 붙는다(예 "..._빙과_요한_dc811cf2ba") → 해시/숫자 꼬리를 벗겨
//    실제 이름 세그먼트를 찾는다. 또 틱톡은 이름(given name)만 쓰기도 함(요한↔정요한) → 정확 일치가
//    없으면 맵 키 중 그 이름으로 '유일하게' 끝나는 항목만 매칭(모호하면 미매칭=오태그 방지).
export function videoAssigneeFromAdTitle(adTitle, videoAssignees = {}) {
  const parts = String(adTitle || '').split('_').map((s) => s.trim()).filter(Boolean);
  if (!parts.length) return '';
  const isTail = (s) => /^[0-9a-f]{6,}$/i.test(s) || /^\d{5,}$/.test(s); // 해시·날짜 등 꼬리
  let idx = parts.length - 1;
  while (idx > 0 && isTail(parts[idx])) idx -= 1;
  const name = parts[idx];
  if (!name) return '';
  if (videoAssignees[name]) return videoAssignees[name];              // 정확 일치(메타 풀네임)
  const suffix = Object.keys(videoAssignees).filter((k) => k !== name && k.endsWith(name));
  return suffix.length === 1 ? videoAssignees[suffix[0]] : '';         // 유일 접미 일치만(요한→정요한)
}

// 상품군 → 스레드 라벨(표시명). jd=쫀득바, p=파인트, jg=제과, 그 외=기타.
export function productLabel(group) {
  if (group === 'jd') return '쫀득바';
  if (group === 'p') return '파인트';
  if (group === 'jg') return '제과';
  if (group === 'pbachi') return '바치케'; // 표기명(대표 지정). 상품코드는 여전히 정확히 'P바치'
  if (group === 'bb') return '크봉이'; // 스레드 표기명(11-25 사용자 지정). 판정 정본은 src/kbong.js
  return '기타';
}

// 상품명이 있는지(공백 제외). 상품명이 없는 제품(위성/온드 등 미지정)은 부정댓글 알림 대상에서 제외한다.
// 주의: '기타' 라벨은 빈 상품명 + 이름은 있으나 미매칭(듬뿍바 DB/C/ZB/BA 등)을 함께 포함하므로,
// 라벨('기타')이 아니라 상품명 원본이 비었는지로 판정해야 명명된 기타 제품을 잘못 제외하지 않는다.
export function hasProductName(target) {
  return String(target?.productName || '').trim().length > 0;
}

// 협찬 카드의 크리에이터×상품 지정 담당자. 협찬 카테고리이고, 채널명에 creator가 포함되며(공백 무시),
// product가 있으면 상품군까지 같을 때만. 여럿 맞으면 가장 긴 creator. 부모 스레드 담당에는 쓰지 않는다
// (스레드는 상품×카테고리 단위라 담당자가 결정적이어야 한다).
export function sponsorshipCreatorAssignee(target, rules = []) {
  if (!String(target?.channelCategory || '').includes('협찬') || !Array.isArray(rules)) return '';
  const name = String(target?.channelName || '').replace(/\s+/g, '').toLowerCase();
  if (!name) return '';
  const group = productGroup(target?.productName);
  const matches = rules
    .filter((rule) => name.includes(rule.creator.replace(/\s+/g, '').toLowerCase()))
    .filter((rule) => !rule.product || productGroup(rule.product) === group)
    .sort((a, b) => b.creator.length - a.creator.length);
  return matches.length ? matches[0].assignee : '';
}

// 지정한 제품×카테고리는 스레드와 개별 카드에 같은 담당자 한 명을 사용한다.
// 소유 YouTube는 기존 스레드 라우팅과 동일하게 인지 영상 담당자에게 배정한다.
// 12-18 사용자: "JD딸연 관련 소재는 모두 김바다님". 딸기연유 쫀득바(JD딸연)는 카테고리(인지·바이럴·협찬·위성·소유YT)
// 무관 쫀득바 대표 담당(jd.primary=김바다)에게 간다. 인지 광고는 상품명이 'JD'로 접혀도 광고명·캠페인명에 남는다.
const JD_DDALYEON_RE = /딸연|딸기\s*연유/i;
export function isJdDdalyeon(target) {
  return JD_DDALYEON_RE.test([target?.productName, target?.adTitle, target?.campaignName, target?.assetName].filter(Boolean).join(' '));
}

function fixedCommentAssignee(group, category, assignees, target) {
  if (group === 'jd' && assignees.jd?.primary && isJdDdalyeon(target)) return assignees.jd.primary;
  if (category.includes('위성채널') && group !== 'p' && group !== 'jg' && assignees.satelliteOverride) {
    return assignees.satelliteOverride;
  }
  if (group !== 'jd' && group !== 'bb') return '';
  const product = assignees[group];
  if (category.includes('위성채널')) return '';
  if (category.includes('인지') || category.includes('소유 youtube')) return product?.awareness || '';
  if (category.includes('협찬')) return (group === 'jd' ? product?.primary : product?.sponsorship) || '';
  if (category.includes('바이럴')) {
    const banner = category.includes('배너');
    const video = category.includes('영상');
    if (group === 'jd' && (banner || video)) return product?.viral || '';
    if (group === 'bb' && banner) return product?.viralBanner || '';
    if (group === 'bb' && video) return product?.viralVideo || '';
  }
  return '';
}

export function assigneeForTarget(target, assignees = {}) {
  const category = String(target?.channelCategory || '').trim().toLowerCase();
  const group = productGroup(target?.productName);
  const fixed = fixedCommentAssignee(group, category, assignees, target);
  if (fixed) return fixed;
  const isBanner = category.includes('바이럴') && category.includes('배너');
  const isVideo = category.includes('바이럴') && category.includes('영상');
  const isSatellite = category.includes('위성채널');
  const isSponsorship = category.includes('협찬');
  const isPowerChannel = category.includes('파워채널') || category.includes('매거진'); // 협찬 (파워채널/매거진)
  const isOwned = category.includes('온드'); // 온드미디어
  const isOwnedYoutube = category.includes('소유'); // 소유 YouTube(자사 유튜브 채널)
  const isAwareness = category.includes('인지'); // 인지(메타) 광고 부정댓글 전용 담당자
  if (group === 'pbachi') {
    // 바치케(2026-11-05 사용자 지정): 협찬 (파워채널/먹스타)·(인플루언서=먹방러)=김보나, 바이럴(배너·영상)=한승민(12-21, 前 박채현),
    // 그 외(인지광고·협찬 매거진·온드·소유 YouTube 등)는 바치케 전담(12-18~ 권예원)
    // (떵개 바치케 협찬 '카드'의 김유진 태그는 buildAlertBlocks의 크리에이터 규칙이 처리한다 — 부모 스레드는 여기 규칙.)
    const isMukstarOrInfluencer = category.includes('먹스타') || category.includes('인플루언서');
    if (isSponsorship && isMukstarOrInfluencer && assignees.pbachiMukstar) return assignees.pbachiMukstar;
    if ((isBanner || isVideo) && assignees.pbachiViral) return assignees.pbachiViral;
    if (assignees.pbachi) return assignees.pbachi;
  } else if (group === 'jd') {
    // 전용 담당 미설정 시 위성은 기존 위성 슬롯, 나머지는 대표 담당으로 폴백한다.
    if (isSatellite) return assignees.jd?.satellite || assignees.satellite || '';
    if (assignees.jd?.primary) return assignees.jd.primary;
  } else if (group === 'p') {
    if (isAwareness && assignees.p?.awareness) return assignees.p.awareness;           // 파인트 인지광고 주담당(카드엔 p.additional 동반)
    if (isOwnedYoutube && assignees.p?.ownedYoutube) return assignees.p.ownedYoutube;  // 파인트 소유 YouTube 주담당(카드엔 p.additional 동반)
    if (isPowerChannel && assignees.p?.powerChannel) return assignees.p.powerChannel;  // 파인트 협찬(파워채널/매거진)
    if (isSponsorship && assignees.p?.sponsorship) return assignees.p.sponsorship;     // 파인트 협찬(인플루언서)
    if (isBanner && assignees.p?.viralBanner) return assignees.p.viralBanner;
    if (isVideo && assignees.p?.viralVideo) return assignees.p.viralVideo;
  } else if (group === 'jg') {
    // 제과는 카테고리 구분 없이 모현진을 부모 스레드 대표 담당자로 쓴다.
    if (assignees.jg?.primary) return assignees.jg.primary;
  } else if (group === 'bb') {
    // 전용 담당 미설정 또는 기타 카테고리는 대표 담당으로 폴백한다.
    if (assignees.bb?.primary) return assignees.bb.primary;
  }
  // 제품별 규칙이 없는 온드·위성은 기존 카테고리 폴백을 사용한다.
  if (isOwned && assignees.owned) return assignees.owned;
  if (isSatellite && assignees.satellite) return assignees.satellite;
  // 인지 광고는 상품군과 무관하게 전용 담당자로. 미지정이면 기존 기본값(other)로 폴백.
  if (isAwareness && assignees.awareness) return assignees.awareness;
  return assignees.other || '';
}

// 인스타그램 게시물 permalink + 댓글 id → 댓글 직링크(그 댓글로 점프). 예:
//   https://www.instagram.com/p/ABC/  +  123  →  https://www.instagram.com/p/ABC/c/123/
// instagram + 숫자 comment id일 때만. 그 외(유튜브/틱톡/비표준 URL)는 원본 URL 유지.
// 공개 지면 댓글은 점프됨. 광고 전용 지면 댓글은 여전히 안 보이지만 원본 대비 손해 없음.
export function commentDeepLink(url, platform, commentId) {
  const u = String(url || '').trim();
  const cid = String(commentId || '').trim();
  if (String(platform || '') !== 'instagram' || !/^\d+$/.test(cid)) return u;
  const m = u.match(/^(https?:\/\/(?:www\.)?instagram\.com\/(?:p|reel|tv)\/[^/?#]+)\/?/i);
  if (!m) return u;
  return `${m[1]}/c/${cid}/`;
}

function esc(text) {
  return String(text || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

// Slack 블록/텍스트 길이 방어. 긴 댓글이 블록 한도(section text 3000자)를 넘기지 않게 자른다.
function truncate(text, max = 500) {
  const s = String(text || '');
  return s.length > max ? s.slice(0, max - 1) + '…' : s;
}

// 작성시간을 KST 'YYYY-MM-DD HH:mm KST'로. epoch(초/밀리초)·ISO 모두 처리.
export function formatKst(ts) {
  if (!ts && ts !== 0) return '-';
  const s = String(ts).trim();
  let ms;
  if (/^\d{9,}$/.test(s)) ms = Number(s) * (s.length <= 10 ? 1000 : 1);
  else { const t = Date.parse(s); if (!Number.isFinite(t)) return s; ms = t; }
  const k = new Date(ms + 9 * 3600 * 1000);
  return k.toISOString().slice(0, 16).replace('T', ' ') + ' KST';
}

export function buildAlertBlocks(target, comment, managedCategories = ['온드미디어', '위성채널'], assignees = {}) {
  const value = JSON.stringify({
    row: target.row,
    commentId: comment.id,
    platform: comment.platform,
    url: target.url,
    source: target.source || '',
    channelCategory: target.channelCategory || '',
  });
  const reason = comment.risk?.matchedTerms?.join(', ') || comment.risk?.reason || '부정 표현';
  // '타 브랜드 언급'은 봇이 숨기지 않고 담당자가 정하는 카드다(12-21 사용자 결정).
  const humanReviewOnly = isHumanReviewOnlyCategory(comment.risk?.category);
  // 채널명(업체명) / 작성자 / 댓글 — 한 라인. 채널명은 게시글 링크, 업체명은 바이럴만.
  const isViral = /바이럴/.test(target.channelCategory || '');
  const company = esc(String(target.company || '').trim());
  // 링크 텍스트: 메타 광고는 광고 이름 원본(adTitle), 그 외는 채널명.
  const channel = esc(target.adTitle || target.channelName || '-');
  const author = esc(comment.username || '-');
  const text = esc(truncate(String(comment.text || '').replace(/\s+/g, ' ').trim()));
  const companyPart = (isViral && company) ? ` (${company})` : '';
  // 링크는 댓글 직링크(instagram + 숫자 comment id일 때). 공개 지면 댓글은 클릭 시 그 댓글로 점프.
  const linkUrl = commentDeepLink(target.url, comment.platform, comment.id);
  const mainLine = `<${linkUrl}|${channel}>${companyPart} / ${author} / ${text}`;
  // 답글(대댓글)은 게시물 댓글 목록에 바로 안 보인다(12-02 위성 틱톡: 쿠팡 파트너스 고정댓글 아래 답글을
  // 담당자가 못 찾음). 어느 댓글 아래 답글인지 카드에 적는다.
  const replyLine = comment.parentId
    ? (comment.parentUsername
      ? `↳ *답글(대댓글)* — *${esc(comment.parentUsername)}* 님 댓글 「${esc(truncate(String(comment.parentText || '').replace(/\s+/g, ' ').trim(), 30))}」 아래 '답글 보기'를 펼쳐야 보입니다`
      : '↳ *답글(대댓글)* — 원댓글 아래 \'답글 보기\'를 펼쳐야 보입니다')
    : '';
  const group = productGroup(target.productName);
  const category = String(target.channelCategory || '').trim().toLowerCase();
  const fixed = fixedCommentAssignee(group, category, assignees, target);
  const baseAssignee = fixed || assigneeForTarget(target, assignees);
  const extras = (Array.isArray(target.extraAssignees) ? target.extraAssignees : []).filter(Boolean);
  // 명시적으로 지정된 담당이 없을 때만 기존 제작자·추가 태그 규칙을 적용한다.
  // 2026-10-22: 'JD복이면 카테고리·제작자 무관 이재원 최우선' override(8/20 de319b2)를 없앴다
  // (쫀득바 위성 카드에 이재원이 태그되는 혼선). JD복은 이제 다른 쫀득바(jd) 상품과 같은 규칙을 따른다.
  // 인지광고의 고정 productName(JD)보다 실제 캠페인명이 우선한다. 캠페인명에 '파인트'가
  // 포함되면 파인트 인지광고 팀(주담당 p.awareness + 추가 p.additional)을 함께 태그한다.
  // ⚠️ 협찬(p.sponsorship)·바이럴(p.viralVideo) 슬롯을 재사용하지 않는다 — 그 슬롯 담당을 바꾸면
  // 인지광고 카드까지 함께 바뀌는 결합이 생긴다(2026-10-01 파인트 인지광고가 김보나로 샌 원인).
  // Meta webhook은 campaign_name을 주지 않으므로 adTitle을 안전한 보조 신호로 쓴다.
  const awarenessIdentity = String(target.campaignName || target.adTitle || '');
  const isPintAwareness = /인지/.test(String(target.channelCategory || '')) && /파인트/i.test(awarenessIdentity);
  const pintAwarenessAssignees = isPintAwareness
    ? [...new Set([assignees.p?.awareness, ...(assignees.p?.additional || [])].filter(Boolean))]
    : [];
  // 파인트 상품의 인지광고·소유YouTube 카드는 주담당(baseAssignee)과 추가 담당을 함께 태그한다.
  // 부모 스레드는 assigneeForTarget의 주담당 1명만 사용한다(제과와 같은 규칙).
  const pCategory = String(target.channelCategory || '');
  const isPintTeamCard = group === 'p' && (/인지/.test(pCategory) || /소유/.test(pCategory));
  const pintTeamAssignees = isPintTeamCard
    ? [...new Set([baseAssignee, ...(assignees.p?.additional || [])].filter(Boolean))]
    : [];
  // 제과 카드는 카테고리 구분 없이 주담당(모현진)과 추가 담당(SLACK_ASSIGNEE_JG_ADDITIONAL)을 함께 태그한다.
  // 11-18 사용자: 장수영은 모든 태그에서 제외 → 추가 담당 변수 삭제(현재 모현진 단독).
  // 부모 스레드는 assigneeForTarget의 주담당(모현진) 1명만 사용한다.
  const isJg = group === 'jg';
  const jgAssignees = isJg
    ? [...new Set([baseAssignee, ...(assignees.jg?.additional || [])].filter(Boolean))]
    : [];
  // 크봉의 전담 카테고리가 아닌 카드는 기존 추가 태그 설정을 적용한다.
  const isBb = group === 'bb';
  const bbAssignees = isBb
    ? [...new Set([baseAssignee, ...(assignees.bb?.additional || [])].filter(Boolean))]
    : [];
  const isCreatorCard = isAdCommentSource(target) || isViral;
  // 협찬 크리에이터×상품 지정(예: 떵개의 바치케 협찬 → 김유진)이면 그 카드는 지정 담당자만 태그한다.
  const sponsorshipCreator = sponsorshipCreatorAssignee(target, assignees.sponsorshipCreators);
  const assigneeIds = fixed ? [fixed] : sponsorshipCreator
    ? [sponsorshipCreator]
    : pintAwarenessAssignees.length
    ? pintAwarenessAssignees
    : pintTeamAssignees.length
      ? pintTeamAssignees
      : jgAssignees.length
        ? jgAssignees
        : bbAssignees.length
        ? bbAssignees
        : isCreatorCard
          ? [...new Set((extras.length ? extras : (baseAssignee ? [baseAssignee] : [])))]
          : [...new Set([baseAssignee, ...extras].filter(Boolean))];
  return [
    { type: 'header', text: { type: 'plain_text', text: humanReviewOnly ? `👀 사람 판단 필요 — ${comment.platform}` : `🚨 부정댓글 감지 — ${comment.platform}` } },
    { type: 'section', text: { type: 'mrkdwn', text: `*[${esc(productLabel(productGroup(target.productName)))}] ${esc(target.channelCategory || '-')}*` } },
    { type: 'section', text: { type: 'mrkdwn', text: mainLine } },
    ...(replyLine ? [{ type: 'context', elements: [{ type: 'mrkdwn', text: replyLine }] }] : []),
    { type: 'section', fields: [
      { type: 'mrkdwn', text: humanReviewOnly ? '*현재상태*\n사람 판단 대기 👀' : '*현재상태*\n미처리 ⏳' },
      { type: 'mrkdwn', text: `*작성시간*\n${formatKst(comment.timestamp)}` },
    ] },
    { type: 'section', text: { type: 'mrkdwn', text: `*분류 근거*\n${esc(reason)}` } },
    ...(humanReviewOnly ? [{ type: 'context', elements: [{ type: 'mrkdwn', text: '다른 브랜드 이름이 나와서 봇이 숨기지 않았어요. 숨길지 [숨김]이나 [무시]로 정해 주세요.' }] }] : []),
    ...(assigneeIds.length ? [{ type: 'section', text: { type: 'mrkdwn', text: `*담당자*\n${assigneeIds.map((id) => `<@${id}>`).join(' ')}` } }] : []),
    { type: 'actions', elements: actionDefinitions(target, managedCategories).map((definition) => button(definition, value)) },
  ];
}

// 같은 프로세스의 알림 카드 발송 최소 간격(전 경로 공통: 일반·메타·틱톡·유튜브·소유).
// 2026-10-16 08:17~18 유튜브 인지광고 아침 배치가 간격 0으로 카드 ~97개를 2분에 몰아 올려
// Slack이 "Due to a high volume of activity, we are not displaying some messages" 안내로 대체했다.
// Slack 채널 게시 권장 한도(≈초당 1건)를 지키도록 config.slackPostMinIntervalMs(운영 로더 기본 1100) 보장.
let lastSlackPostAt = 0;
async function paceSlackPost(config) {
  const gap = Number(config?.slackPostMinIntervalMs || 0);
  if (gap > 0) {
    const waitMs = lastSlackPostAt + gap - Date.now();
    if (waitMs > 0) await new Promise((resolve) => setTimeout(resolve, waitMs));
  }
  lastSlackPostAt = Date.now();
}

export async function sendAlert(config, target, comment, fetchImpl = fetch, threadTs = null) {
  if (!config.slackBotToken) throw new Error('Missing environment variable: SLACK_BOT_TOKEN');
  await paceSlackPost(config);
  const blocks = buildAlertBlocks(target, comment, config.managedChannelCategories, config.slackAssignees);
  if (threadTs) {
    await fetchImpl('https://slack.com/api/reactions.remove', {
      method: 'POST',
      headers: { authorization: `Bearer ${config.slackBotToken}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        channel: config.slackChannelId,
        timestamp: threadTs,
        name: config.completedThreadEmoji || DEFAULT_COMPLETED_THREAD_EMOJI,
      }),
    }).then((x) => x.json()).catch(() => ({}));
  }
  const response = await fetchImpl('https://slack.com/api/chat.postMessage', {
    method: 'POST', headers: { authorization: `Bearer ${config.slackBotToken}`, 'content-type': 'application/json' },
    body: JSON.stringify({
      channel: config.slackChannelId,
      text: `${isHumanReviewOnlyCategory(comment.risk?.category) ? '사람 판단 필요' : '부정댓글 감지'}: ${truncate(comment.text, 200)}`,
      blocks,
      ...(threadTs ? { thread_ts: threadTs } : {}),   // 날짜×분류 스레드에 답글로. 없으면 최상위 발송.
    }),
  });
  const payload = await response.json();
  if (!payload.ok) throw new Error(`Slack API: ${payload.error || 'unknown_error'}`);
  return payload;
}

// 바이럴(영상/배너) 업체별 복사용 메시지. 담당자가 그대로 복사해 업체에 보낼 수 있게.
//   [업체명]
//
//   담당자님 하기 게시물 댓글 관리 부탁 드립니다!
//   <게시물 URL들>
// items: [{ url, nickname, text }] — 부정댓글별로 "링크 / 닉네임 / 댓글내용" 한 줄. (url+text로 중복 제거)
// 코드블록으로 감싸 Slack 자체 [복사] 버튼 노출. 코드블록을 깨는 백틱은 제거.
export function buildViralCopyMessage(company, items) {
  const head = String(company || '').replace(/`/g, '').trim() || '-';
  const seen = new Set();
  const lines = [];
  for (const it of (Array.isArray(items) ? items : [])) {
    const url = String(it?.url || '').trim();
    const nick = (String(it?.nickname || '').replace(/`/g, '').trim()) || '-';
    const text = String(it?.text || '').replace(/`/g, '').replace(/\s+/g, ' ').trim();
    if (!url && !text) continue;
    const key = `${url}|${text}`;
    if (seen.has(key)) continue;
    seen.add(key);
    lines.push(`${url} / ${nick} / ${text}`);
  }
  return `\`\`\`\n[${head}]\n\n담당자님 하기 게시물에 광고의심 및 부정댓글 관리 부탁 드립니다!\n${lines.join('\n')}\n\`\`\``;
}

// 스레드에 일반 텍스트 답글 발송(복사용 메시지 등). 링크 미리보기(unfurl) 끔.
export async function postThreadText(config, threadTs, text, fetchImpl = fetch) {
  const res = await fetchImpl('https://slack.com/api/chat.postMessage', {
    method: 'POST',
    headers: { authorization: `Bearer ${config.slackBotToken}`, 'content-type': 'application/json' },
    body: JSON.stringify({ channel: config.slackChannelId, text, thread_ts: threadTs, unfurl_links: false, unfurl_media: false }),
  });
  const payload = await res.json();
  if (!payload.ok) throw new Error(`Slack API: ${payload.error || 'unknown_error'}`);
  return payload;
}

// 스레드에 Block Kit 답글 발송. text는 알림/접근성용 fallback으로 항상 함께 보낸다.
export async function postThreadBlocks(config, threadTs, text, blocks, fetchImpl = fetch) {
  return postSlackMessageWithRetry(config, {
    channel: config.slackChannelId,
    text,
    blocks,
    thread_ts: threadTs,
    unfurl_links: false,
    unfurl_media: false,
  }, fetchImpl, {
    maxRetries: 5,
    fallbackDelayMs: 1100,
  });
}

export function verifySlackSignature({ signingSecret, timestamp, signature, rawBody, now = Date.now() }) {
  if (!signingSecret || !timestamp || !signature) return false;
  if (Math.abs(now / 1000 - Number(timestamp)) > 300) return false;
  const expected = `v0=${createHmac('sha256', signingSecret).update(`v0:${timestamp}:${rawBody}`).digest('hex')}`;
  const left = Buffer.from(expected); const right = Buffer.from(signature);
  return left.length === right.length && timingSafeEqual(left, right);
}
