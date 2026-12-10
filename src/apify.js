const API = 'https://api.apify.com/v2';

// 요청 1개당 상한. 없으면 Node fetch가 응답 없는 요청을 ~5분 붙잡고 있다가 'fetch failed'로 끝난다
// (12-09 회차들이 시작 5~8분 뒤 실패). 짧게 끊고 재시도하는 편이 낫다.
const REQUEST_TIMEOUT_MS = { start: 60_000, poll: 60_000, dataset: 180_000 };

// 'fetch failed'만으로는 원인을 모른다 → 원인 코드(예: UND_ERR_HEADERS_TIMEOUT, ECONNRESET)를 붙인다.
function describeFetchError(error) {
  const code = error?.cause?.code || error?.cause?.name || (error?.name === 'TimeoutError' ? 'request_timeout' : '');
  const message = String(error?.message || error);
  if (!code || message.includes(code)) return error;
  // DOMException(TimeoutError)의 message는 읽기 전용 → 새 오류로 감싸되 name·cause는 유지(재시도 판정용).
  const wrapped = new Error(`${message} (${code})`, { cause: error?.cause || error });
  wrapped.name = error?.name || 'Error';
  return wrapped;
}

async function apifyJson(url, options, fetchImpl, timeoutMs = 0) {
  const request = timeoutMs > 0 && typeof AbortSignal?.timeout === 'function'
    ? { ...options, signal: AbortSignal.timeout(timeoutMs) } : options;
  let response;
  let text;
  try {
    response = await fetchImpl(url, request);
    text = await response.text();
  } catch (error) {
    throw describeFetchError(error);
  }
  if (!response.ok) throw new Error(`Apify HTTP ${response.status}: ${text.slice(0, 300)}`);
  return JSON.parse(text);
}

// 12-09: 인스타 실행이 3회 연속 'fetch failed'로 통째로 실패했다(각 회차 ~8분 폴링 중 요청 1번이 끊김).
// 이미 돈 내고 돌고 있는 actor 결과를 버리지 않도록, 상태 확인·결과 받기(읽기 전용 GET)만 짧게 재시도한다.
// actor 시작(POST)은 재시도하지 않는다 — 중복 실행·중복 과금 방지.
const READ_RETRY_DELAYS_MS = [2_000, 5_000, 10_000];

function isTransientReadError(error) {
  const message = String(error?.message || '');
  if (/^Apify HTTP (408|429|5\d\d)\b/.test(message)) return true;
  if (/^Apify HTTP /.test(message)) return false; // 4xx(토큰·권한·없는 run)는 재시도해도 같다
  return ['TypeError', 'TimeoutError', 'AbortError'].includes(error?.name)
    || /fetch failed|network|ECONNRESET|ETIMEDOUT|EAI_AGAIN|socket|terminated|timeout/i.test(message);
}

async function apifyReadJson(url, fetchImpl, delays = READ_RETRY_DELAYS_MS, timeoutMs = REQUEST_TIMEOUT_MS.poll) {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await apifyJson(url, {}, fetchImpl, timeoutMs);
    } catch (error) {
      if (attempt >= delays.length || !isTransientReadError(error)) throw error;
      console.warn(`[apify] 읽기 요청 일시 실패 → ${delays[attempt] / 1000}s 후 재시도(${attempt + 1}/${delays.length}): ${error.message}`);
      await new Promise((resolve) => setTimeout(resolve, delays[attempt]));
    }
  }
}

function actorUrl(actorId, token) {
  return `${API}/acts/${encodeURIComponent(actorId)}/runs?token=${encodeURIComponent(token)}`;
}

function deepInputOverrides(platform, commentLimit) {
  const limit = Number.isFinite(Number(commentLimit)) ? Number(commentLimit) : 100;
  if (platform === 'instagram') return { resultsLimit: limit, includeNestedComments: true };
  if (platform === 'youtube') return { maxComments: limit, oldestCommentDate: '14 days' };
  if (platform === 'tiktok') return { commentsPerPost: limit, maxRepliesPerComment: 15 };
  if (platform === 'twitter') return { maxItems: Math.max(limit, 10) };
  return {};
}

export function buildActorInput(platform, actorInput, targets, options = {}) {
  const urls = targets.map((target) => target.url);
  const extra = options.deepScan ? deepInputOverrides(platform, options.commentLimit) : {};
  if (platform === 'instagram') {
    // 12-03 되돌림: 평소 수집에 includeNestedComments:true를 켠 뒤(58ac6ec) 대상당 댓글이 ~29개→1개 미만으로 급감
    // (5개 게시물에 댓글 1개+오류항목). 답글은 깊은 스캔(deepInputOverrides, 원래 true·정상 수집 확인)에서만 받는다.
    return { resultsLimit: 10, includeNestedComments: false, ...actorInput, ...extra, directUrls: urls };
  }
  if (platform === 'youtube') {
    return {
      maxComments: 30,
      sortCommentsBy: 'NEWEST_FIRST',
      oldestCommentDate: '7 days',
      ...actorInput,
      ...extra,
      startUrls: urls.map((url) => ({ url })),
    };
  }
  if (platform === 'tiktok') {
    return { commentsPerPost: 30, maxRepliesPerComment: 0, ...actorInput, ...extra, postURLs: urls };
  }
  if (platform === 'twitter') {
    return { maxItems: Math.max(10, urls.length * 30), useSearch: false, ...actorInput, ...extra, startUrls: urls };
  }
  throw new Error(`Unsupported Apify platform: ${platform}`);
}

export async function runActor(config, platform, targets, fetchImpl = fetch, options = {}) {
  const actor = config.actors[platform];
  const input = buildActorInput(platform, actor.input, targets, options);
  const started = await apifyJson(actorUrl(actor.id, config.apifyApiToken), {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(input),
  }, fetchImpl, REQUEST_TIMEOUT_MS.start);
  const run = started.data;
  const deadline = Date.now() + config.runTimeoutMs;
  let status = run.status;

  while (!['SUCCEEDED', 'FAILED', 'ABORTED', 'TIMED-OUT'].includes(status)) {
    if (Date.now() >= deadline) {
      // 로컬 폴링만 포기하면 Apify actor는 계속 돌아 비용이 누적될 수 있다. best-effort abort 후 재시도한다.
      try {
        await fetchImpl(`${API}/actor-runs/${run.id}/abort?token=${encodeURIComponent(config.apifyApiToken)}`, { method: 'POST' });
      } catch { /* 원래 timeout 오류를 유지 */ }
      throw new Error(`Apify ${platform} run timed out`);
    }
    await new Promise((resolve) => setTimeout(resolve, config.pollIntervalMs));
    const current = await apifyReadJson(`${API}/actor-runs/${run.id}?token=${encodeURIComponent(config.apifyApiToken)}`, fetchImpl, options.readRetryDelaysMs);
    status = current.data.status;
  }
  if (status !== 'SUCCEEDED') throw new Error(`Apify ${platform} run ended with ${status}`);

  const datasetId = run.defaultDatasetId;
  const dataset = await apifyReadJson(`${API}/datasets/${datasetId}/items?clean=true&format=json&token=${encodeURIComponent(config.apifyApiToken)}`, fetchImpl, options.readRetryDelaysMs, REQUEST_TIMEOUT_MS.dataset);
  return Array.isArray(dataset) ? dataset : [];
}

export function chunkActorTargets(platform, targets, config = {}) {
  const requested = platform === 'tiktok' ? Number(config.tiktokBatchSize || 50) : targets.length;
  const size = Math.max(1, Number.isFinite(requested) ? Math.floor(requested) : targets.length || 1);
  const chunks = [];
  for (let index = 0; index < targets.length; index += size) chunks.push(targets.slice(index, index + size));
  return chunks;
}

// 플랫폼 내 청크 실패를 격리한다. 성공 청크는 즉시 반환되어 댓글 분류·last_count 갱신에 사용되고,
// 실패 청크만 다음 회차에 재시도된다. TikTok 외 플랫폼은 기존처럼 단일 청크다.
export async function runActorBatches(
  config,
  platform,
  targets,
  fetchImpl = fetch,
  options = {},
  runner = runActor,
) {
  const successes = [];
  const failures = [];
  const chunks = chunkActorTargets(platform, targets, config);
  for (let index = 0; index < chunks.length; index += 1) {
    const chunk = chunks[index];
    try {
      const items = await runner(config, platform, chunk, fetchImpl, options);
      successes.push({ index, targets: chunk, items });
    } catch (error) {
      failures.push({ index, targets: chunk, error: String(error?.message || error) });
      console.error(`[apify:${platform}] batch ${index + 1}/${chunks.length} failed (${chunk.length} targets): ${error.message}`);
    }
  }
  return { totalBatches: chunks.length, successes, failures };
}
