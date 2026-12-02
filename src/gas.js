import { extractPostKey } from './delta.js';
import { isEvergreenCategory } from './schedule.js';

function endpoint(base, params) {
  const url = new URL(base);
  for (const [key, value] of Object.entries(params)) url.searchParams.set(key, String(value));
  return url;
}

async function readJson(response) {
  const text = await response.text();
  if (!response.ok) throw new Error(`GAS HTTP ${response.status}: ${text.slice(0, 300)}`);
  // GAS는 스크립트 예외 시 200 + HTML 오류 페이지를 반환한다(예: 시트 헤더 누락으로 throw).
  // 그대로 JSON.parse하면 "Unexpected token '<'"라는 암호 같은 오류만 남아 진단이 늦다.
  // → HTML을 감지해 실제 원인(errorMessage)을 담은 명확한 오류로 바꿔 던진다(로그/알림 즉시 진단).
  if (text.trimStart().startsWith('<')) {
    // 실제 오류 페이지는 앞부분이 긴 <script>(ppConfig 등)라 그대로 자르면 원인이 잘려 빈 문자열이 된다
    // (12-02 '업로드일' 헤더 삭제 때 로그·알림에 원인이 안 찍힘) → script/style 제거 후 'Error:' 문장을 우선 추출.
    const visible = text
      .replace(/<script[\s\S]*?<\/script>/gi, ' ')
      .replace(/<style[\s\S]*?<\/style>/gi, ' ')
      .replace(/<[^>]+>/g, ' ')
      .replace(/&#39;/g, "'").replace(/&quot;/g, '"').replace(/&amp;/g, '&')
      .replace(/\s+/g, ' ')
      .trim();
    const errorSentence = visible.match(/(?:Error|오류|에러)\s*:\s*[^]*$/);
    const detail = (errorSentence ? errorSentence[0] : visible).slice(0, 200);
    throw new Error(`GAS가 JSON 대신 오류 페이지 반환(시트 헤더 누락 등 스크립트 오류 가능): ${detail}`);
  }
  const payload = JSON.parse(text);
  if (payload.ok === false) throw new Error(payload.error || 'GAS request failed');
  return payload;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isTiktokShortUrl(value) {
  try {
    const host = new URL(value).hostname.replace(/^www\./, '').toLowerCase();
    return host === 'vt.tiktok.com' || host === 'vm.tiktok.com';
  } catch {
    return false;
  }
}

async function resolveTiktokShortUrl(url, fetchImpl) {
  const attempts = [
    { method: 'HEAD', redirect: 'follow' },
    { method: 'GET', redirect: 'follow' },
  ];
  let lastError;
  for (const options of attempts) {
    try {
      const response = await fetchImpl(url, options);
      const resolved = String(response.url || '').trim();
      if (resolved && resolved !== url && /tiktok\.com/i.test(resolved)) return resolved;
      if (response.ok && resolved) return resolved;
    } catch (error) {
      lastError = error;
    }
  }
  if (lastError) console.error(`[gas] TikTok short URL resolve failed: ${url} — ${lastError.message}`);
  return url;
}

export async function resolveTargetUrls(targets, fetchImpl = fetch) {
  const out = [];
  for (const target of targets) {
    const url = String(target.url || '').trim();
    if (!isTiktokShortUrl(url)) {
      out.push(target);
      continue;
    }
    const resolvedUrl = await resolveTiktokShortUrl(url, fetchImpl);
    out.push(resolvedUrl && resolvedUrl !== url ? { ...target, originalUrl: target.originalUrl || url, url: resolvedUrl } : target);
  }
  return out;
}

// GAS 대상 목록 캐시(장애 대비). 성공 시 저장하고, GAS가 8회 재시도 후에도 전면 실패하면
// 마지막 성공분으로 degraded 운영한다(GAS 자기 출력이라 정책 재현 갭이 없음). 저장은 resolve 이후분.
// gas_target_cache: 단일 행(id int PK, targets jsonb, count int, fetched_at timestamptz).
// ⚠️ 테이블 없거나 실패해도 무시(fail-open) — 캐시가 core 모니터링을 절대 막지 않는다.
export async function saveTargetCache(config, targets, fetchImpl = fetch, now = Date.now()) {
  if (!config.supabaseUrl || !config.supabaseKey || !Array.isArray(targets) || !targets.length) return;
  try {
    const response = await fetchImpl(`${config.supabaseUrl}/rest/v1/gas_target_cache?on_conflict=id`, {
      method: 'POST',
      headers: {
        apikey: config.supabaseKey, Authorization: `Bearer ${config.supabaseKey}`,
        'Content-Type': 'application/json', Prefer: 'resolution=merge-duplicates,return=minimal',
      },
      body: JSON.stringify([{ id: 1, targets, count: targets.length, fetched_at: new Date(now).toISOString() }]),
    });
    if (!response.ok) {
      throw new Error(`HTTP ${response.status}; apply supabase/009_gas_target_cache.sql and verify primary key (id)`);
    }
  } catch (error) {
    console.error('[gas] 대상 캐시 저장 실패(무시):', error.message);
  }
}

export async function loadTargetCache(config, fetchImpl = fetch) {
  if (!config.supabaseUrl || !config.supabaseKey) return null;
  try {
    const res = await fetchImpl(
      `${config.supabaseUrl}/rest/v1/gas_target_cache?id=eq.1&select=targets,count,fetched_at`,
      { headers: { apikey: config.supabaseKey, Authorization: `Bearer ${config.supabaseKey}` } },
    );
    if (!res.ok) {
      console.error(
        `[gas] 대상 캐시 조회 불가(무시): HTTP ${res.status}; `
        + 'apply supabase/009_gas_target_cache.sql and verify primary key (id)',
      );
      return null;
    }
    const rows = await res.json();
    const row = Array.isArray(rows) ? rows[0] : null;
    if (!row || !Array.isArray(row.targets) || !row.targets.length) return null;
    return { targets: row.targets, fetchedAt: row.fetched_at || '', count: row.count };
  } catch (error) {
    console.error('[gas] 대상 캐시 조회 실패(무시):', error.message);
    return null;
  }
}

// GAS evergreen 상한에 잘린 온드/위성 대상을 DB(sponsored_posts, 시트의 원천=pullFromDB)에서 보충한다.
// 온드/위성 정책은 단순(활성 + 카테고리, 나이 무관)이라 재현 갭이 작다. GAS 응답 필드 모양을 그대로 맞추고
// 상품명 등은 기존처럼 delta.js가 DB에서 붙인다. 실패해도 GAS 대상만으로 진행(fail-open).
const EVERGREEN_PLATFORMS = new Set(['instagram', 'youtube', 'tiktok', 'twitter']);
function platformOfUrl(url) {
  const host = (() => { try { return new URL(url).hostname.replace(/^www\./, ''); } catch { return ''; } })();
  if (/(^|\.)instagram\.com$/.test(host)) return 'instagram';
  if (/(^|\.)(youtube\.com|youtu\.be)$/.test(host)) return 'youtube';
  if (/(^|\.)tiktok\.com$/.test(host)) return 'tiktok';
  if (/(^|\.)(x\.com|twitter\.com)$/.test(host)) return 'twitter';
  return '';
}

export async function supplementEvergreenTargets(config, targets, fetchImpl = fetch) {
  if (!config.supabaseUrl || !config.supabaseKey) return [];
  const have = new Set(targets.map((t) => extractPostKey(t.url)).filter(Boolean));
  const rows = [];
  try {
    for (let offset = 0; ; offset += 1000) {
      const res = await fetchImpl(
        `${config.supabaseUrl}/rest/v1/sponsored_posts?select=id,url,channel_type,account_name,posted_at`
          + `&ended_at=is.null&order=id.asc&offset=${offset}&limit=1000`,
        { headers: { apikey: config.supabaseKey, Authorization: `Bearer ${config.supabaseKey}` } },
      );
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const page = await res.json();
      rows.push(...page);
      if (page.length < 1000) break;
    }
  } catch (error) {
    console.error('[gas] evergreen 보충 조회 실패(무시, GAS 대상만 사용):', error.message);
    return [];
  }
  const added = [];
  for (const row of rows) {
    const category = String(row.channel_type || '').trim();
    if (!isEvergreenCategory(category)) continue;
    const url = String(row.url || '').trim();
    const platform = platformOfUrl(url);
    const key = extractPostKey(url);
    if (!key || !EVERGREEN_PLATFORMS.has(platform) || have.has(key)) continue;
    have.add(key);
    const postedAt = row.posted_at ? new Date(row.posted_at).toISOString() : '';
    added.push({
      row: null, url, channelName: String(row.account_name || '').trim(), channelCategory: category,
      platform, company: '', uploadedAt: postedAt, publishedAt: postedAt, postedAt,
      source: 'db-evergreen-supplement',
    });
  }
  return added;
}

export async function fetchTargets(config, fetchImpl = fetch, now = Date.now()) {
  const baseUrl = endpoint(config.gasWebAppUrl, {
    action: 'sponsoredTargets',
    key: config.gasVerifyToken,
  });
  const maxAttempts = Math.max(1, Number(config.gasFetchRetries || 4));
  let requestLimit = Math.max(1, Number(config.targetBatchSize) || 1000);
  let lastError;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      // 재시도마다 URL도 새로 만든다. 한 번 반환된 Apps Script HTML 오류 페이지가
      // 동일 URL에 재사용되면 no-cache 헤더만으로는 복구되지 않는 경우가 있다.
      const requestUrl = new URL(baseUrl);
      requestUrl.searchParams.set('limit', String(requestLimit));
      requestUrl.searchParams.set('_cb', String((Date.now() * 10) + attempt));
      const response = await fetchImpl(requestUrl, {
        method: 'GET',
        redirect: 'follow',
        cache: 'no-store',
        headers: { 'cache-control': 'no-cache', pragma: 'no-cache' },
      });
      const payload = await readJson(response);
      const targets = payload.result?.targets || [];
      const cap = Number(requestLimit);
      // 기대 고유 타겟 수 = 원본 eligible − 중복(dedup). GAS v83부터 total=targets.length라
      // total로는 상한 잘림을 못 잡는다(항상 동일) → meta.rawEligibleCount − duplicateCount로 판정.
      // 구(舊) 응답 호환: meta 없으면 total(=dedup 전 개수)로 폴백.
      const meta = payload.result?.meta || {};
      const rawEligible = Number(meta.rawEligibleCount);
      const dupCount = Number(meta.duplicateCount) || 0;
      const expected = Number.isFinite(rawEligible) ? rawEligible - dupCount : Number(payload.result?.total);
      // 진짜 상한(batch cap) truncation일 때만 전체 실패(699/817 재발 방지): 받은 대상이 상한에
      // 도달했는데 기대치가 그보다 크면 = 상한에 잘린 것 → fail-loud.
      if (Number.isFinite(expected) && expected > targets.length && Number.isFinite(cap) && targets.length >= cap) {
        const error = new Error(
          `GAS 대상이 상한으로 잘렸습니다: returned=${targets.length}, expected=${expected}, limit=${requestLimit}. `
          + 'TARGET_BATCH_SIZE를 올리거나 GAS evergreen 상한을 확인하세요.',
        );
        error.code = 'GAS_TARGET_BATCH_TRUNCATED';
        error.expected = expected;
        throw error;
      }
      // 상한과 무관한 소량 불일치(dedup 외 원인으로 returned≪limit)는 전체 모니터링을 중단하지 않는다 —
      // 받은 대상으로 진행하고 경고만 남긴다(로그=비-침묵). 진짜 감시 누락은 target-sync-watchdog가
      // DB↔GAS 대조로 독립 감지·알림하므로 여기서 run을 죽일 필요가 없다. dedup만이면(expected==returned) 무경고.
      // GAS 내부 evergreen(온드/위성) 상한은 요청 limit와 별개로 고정(2026-10-12 실측 evergreenLimit=1000,
      // evergreen 1096 → 신규 위성글 ~96건 조용히 누락). 요청 파라미터로 못 올리므로 원인을 명시해 남긴다.
      const evergreenLimit = Number(meta.evergreenLimit);
      const evergreenCount = Number(meta.evergreenCount);
      const evergreenCapped = Number.isFinite(evergreenLimit) && Number.isFinite(evergreenCount) && evergreenCount > evergreenLimit
        ? { evergreenCount, evergreenLimit, dropped: evergreenCount - evergreenLimit }
        : null;
      if (evergreenCapped) {
        console.error(
          `[gas] GAS evergreen(온드/위성) 상한 초과: evergreen=${evergreenCount} > evergreenLimit=${evergreenLimit} → `
          + `약 ${evergreenCapped.dropped}건 미전달. Apps Script sponsoredTargets의 evergreen 상한 상향 필요(요청 limit로는 못 올림).`,
        );
      } else if (Number.isFinite(expected) && expected > targets.length) {
        console.error(
          `[gas] 대상 일부 누락(상한 아님): returned=${targets.length}, expected=${expected}, limit=${requestLimit}. `
          + '받은 대상으로 진행합니다(감시 누락 감지는 target-sync-watchdog).',
        );
      }
      const resolved = await resolveTargetUrls(targets, fetchImpl);
      if (evergreenCapped) {
        const supplement = await supplementEvergreenTargets(config, resolved, fetchImpl);
        resolved.push(...supplement);
        evergreenCapped.supplemented = supplement.length;
        resolved.evergreenCapped = evergreenCapped;
        console.error(`[gas] evergreen 상한 초과분 DB 보충: +${supplement.length}건 (총 ${resolved.length})`);
      }
      await saveTargetCache(config, resolved, fetchImpl, now); // 성공분 캐시(장애 대비). best-effort.
      return resolved;
    } catch (error) {
      lastError = error;
      if (attempt >= maxAttempts) break;
      // 대상 증가로 상한에 걸린 경우 같은 limit로 8번 반복해도 절대 회복되지 않는다.
      // 다음 재시도는 기대치보다 여유 있게 자동 확장하고, GHA 변수는 안전한 초기값 역할만 한다.
      if (error?.code === 'GAS_TARGET_BATCH_TRUNCATED') {
        const expected = Number(error.expected);
        requestLimit = Math.min(
          20_000,
          Math.max(requestLimit * 2, Number.isFinite(expected) ? expected + 100 : 0),
        );
      }
      const delayMs = Math.min(1500 * attempt, 5000);
      const limitNote = error?.code === 'GAS_TARGET_BATCH_TRUNCATED' ? ` · nextLimit=${requestLimit}` : '';
      console.error(`[gas] sponsoredTargets 조회 실패(${attempt}/${maxAttempts}) — ${delayMs}ms 후 재시도${limitNote}: ${error.message}`);
      await sleep(delayMs);
    }
  }
  // GAS 8회 전면 실패 → 마지막 성공 캐시로 degraded 운영(있으면). 없으면 기존대로 throw.
  const cached = await loadTargetCache(config, fetchImpl);
  if (cached && cached.targets.length) {
    const ageHours = cached.fetchedAt ? (now - Date.parse(cached.fetchedAt)) / 36e5 : null;
    console.error(`[gas] GAS 전면 실패 → 캐시 대상 ${cached.targets.length}건으로 degraded 운영(${ageHours != null ? `${ageHours.toFixed(1)}h 전` : '시각미상'})`);
    const out = cached.targets.slice();
    out.degradedFallback = {
      source: 'gas-cache', fetchedAt: cached.fetchedAt, ageHours, count: cached.targets.length,
      error: String(lastError?.message || '').slice(0, 200),
    };
    return out;
  }
  throw lastError;
}

export async function submitResult(config, target, comments, error = '', fetchImpl = fetch) {
  if (config.dryRun) return { dryRun: true, url: target.url, comments: comments.length };
  const url = endpoint(config.gasWebAppUrl, {
    action: 'sponsoredRpaResult',
    key: config.gasVerifyToken,
  });
  const response = await fetchImpl(url, {
    method: 'POST',
    redirect: 'follow',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      row: target.row,
      url: target.url,
      channelName: target.channelName || '',
      platform: target.platform,
      collector: 'APIFY',
      slackChannelId: config.slackChannelId,
      channelCategory: target.channelCategory || '',
      comments,
      error,
    }),
  });
  return readJson(response);
}
