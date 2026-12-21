import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';

const monitorWorkflow = readFileSync(new URL('../.github/workflows/monitor.yml', import.meta.url), 'utf8');
const awarenessAutoHideWorkflow = readFileSync(
  new URL('../.github/workflows/awareness-auto-hide.yml', import.meta.url),
  'utf8',
);
const ownerChannelWorkflow = readFileSync(
  new URL('../.github/workflows/youtube-owner-channel.yml', import.meta.url),
  'utf8',
);
const repeatOffenderWorkflow = readFileSync(
  new URL('../.github/workflows/youtube-repeat-offender-report.yml', import.meta.url),
  'utf8',
);
const heartbeatWorkflow = readFileSync(new URL('../.github/workflows/heartbeat.yml', import.meta.url), 'utf8');
const floorWakeWorkflow = readFileSync(
  new URL('../.github/workflows/monitor-floor-wake.yml', import.meta.url),
  'utf8',
);
const moderationWatchdogWorkflow = readFileSync(
  new URL('../.github/workflows/moderation-execution-watchdog.yml', import.meta.url),
  'utf8',
);
const youtubeAdsBackfillWorkflow = readFileSync(
  new URL('../.github/workflows/youtube-ads-backfill.yml', import.meta.url),
  'utf8',
);
const heldReviewWorkflow = readFileSync(
  new URL('../.github/workflows/youtube-owner-held-review.yml', import.meta.url),
  'utf8',
);
const pendingHideWorkflow = readFileSync(
  new URL('../.github/workflows/youtube-owner-pending-hide.yml', import.meta.url),
  'utf8',
);

function assigneeEnvCount(workflow, variable) {
  return (workflow.match(new RegExp(`${variable}:`, 'g')) || []).length;
}
function assertAssigneeEnv(workflow, variable, message) {
  assert.match(workflow, new RegExp(`${variable}:\\s*\\$\\{\\{\\s*vars\\.${variable}\\s*\\}\\}`), message);
}

function duplicateEnvKeys(workflow) {
  const lines = workflow.split(/\r?\n/);
  const duplicates = [];
  for (let i = 0; i < lines.length; i += 1) {
    const env = lines[i].match(/^(\s*)env:\s*$/);
    if (!env) continue;
    const envIndent = env[1].length;
    const seen = new Set();
    for (let j = i + 1; j < lines.length; j += 1) {
      const line = lines[j];
      if (!line.trim() || line.trimStart().startsWith('#')) continue;
      const indent = line.match(/^\s*/)[0].length;
      if (indent <= envIndent) break;
      const key = line.match(/^\s*([A-Z][A-Z0-9_]+):/i)?.[1];
      if (!key) continue;
      if (seen.has(key)) duplicates.push(key);
      seen.add(key);
    }
  }
  return duplicates;
}

test('owner-channel workflow env 블록은 중복 키 없이 GitHub가 파싱 가능하다', () => {
  assert.deepEqual(duplicateEnvKeys(ownerChannelWorkflow), []);
});

test('모든 워크플로 env 블록은 중복 키가 없다(담당자 변수 일괄삽입 회귀 방지)', () => {
  // 담당자 변수를 여러 워크플로에 일괄 추가할 때 같은 env 블록에 키가 두 번 들어간 사고(8a27b5e)가 있었다.
  const dir = new URL('../.github/workflows/', import.meta.url);
  for (const name of readdirSync(dir).filter((file) => file.endsWith('.yml'))) {
    const workflow = readFileSync(new URL(name, dir), 'utf8');
    assert.deepEqual(duplicateEnvKeys(workflow), [], `${name}: duplicate env keys`);
  }
});

test('신규 상품군 담당자 변수를 라우팅 런타임에 전달한다(JD_PRIMARY·JD_VIRAL·PBACHI·P_OWNED_YOUTUBE·P_ADDITIONAL)', () => {
  // monitor(전 알림)·watchdog(미해결 재알림)는 모든 상품×카테고리 담당자를 계산하므로 5종을 넘겨야 한다.
  for (const workflow of [monitorWorkflow, moderationWatchdogWorkflow]) {
    for (const variable of [
      'SLACK_ASSIGNEE_JD_PRIMARY',
      'SLACK_ASSIGNEE_JD_VIRAL',
      'SLACK_ASSIGNEE_PBACHI',
      'SLACK_ASSIGNEE_P_OWNED_YOUTUBE',
      'SLACK_ASSIGNEE_P_ADDITIONAL',
    ]) {
      assertAssigneeEnv(workflow, variable);
    }
  }
  // owner-channel 소유영상→인지광고 라우팅은 상품별 primary(김바다·이재원·모현진·박지원)를 모두 넘겨야
  // 황경원 폴백을 막는다(2026-09-28 쫀득바 오태그와 동종). PBACHI는 JD_PRIMARY와 같은 스텝마다 동반돼야
  // 하므로 등장 횟수가 일치해야 한다(owner_monitor 스텝 누락 방지).
  for (const variable of [
    'SLACK_ASSIGNEE_JD_PRIMARY',
    'SLACK_ASSIGNEE_PBACHI',
    'SLACK_ASSIGNEE_JG_PRIMARY',
    'SLACK_ASSIGNEE_P_AWARENESS',
    'SLACK_ASSIGNEE_P_ADDITIONAL',
  ]) {
    assertAssigneeEnv(ownerChannelWorkflow, variable);
  }
  // 상품별 라우팅 변수는 같은 스텝마다 동반돼야 한다(owner_monitor 스텝 누락 방지).
  for (const variable of ['SLACK_ASSIGNEE_PBACHI', 'SLACK_ASSIGNEE_P_ADDITIONAL']) {
    assert.equal(
      assigneeEnvCount(ownerChannelWorkflow, variable),
      assigneeEnvCount(ownerChannelWorkflow, 'SLACK_ASSIGNEE_JD_PRIMARY'),
      `owner-channel: ${variable} must accompany JD_PRIMARY in every product-routing step`,
    );
  }
});

test('협찬 파워채널 담당자 변수를 메인 감시 런타임에 전달한다', () => {
  assert.match(
    monitorWorkflow,
    /SLACK_ASSIGNEE_JD_POWER_CHANNEL:\s*\$\{\{\s*vars\.SLACK_ASSIGNEE_JD_POWER_CHANNEL\s*\}\}/,
  );
  assert.match(
    monitorWorkflow,
    /SLACK_ASSIGNEE_P_POWER_CHANNEL:\s*\$\{\{\s*vars\.SLACK_ASSIGNEE_P_POWER_CHANNEL\s*\}\}/,
  );
});

test('상습 악플러 리포트가 제품별 인지광고 담당자 변수를 전달받는다', () => {
  for (const variable of [
    'SLACK_ASSIGNEE_OTHER',
    'SLACK_ASSIGNEE_AWARENESS',
    'SLACK_ASSIGNEE_P_AWARENESS',
    'SLACK_ASSIGNEE_JG_PRIMARY',
  ]) {
    const pattern = new RegExp(`${variable}:\\s*\\$\\{\\{\\s*vars\\.${variable}\\s*\\}\\}`);
    assert.match(repeatOffenderWorkflow, pattern);
  }
});

test('제과 담당자 변수를 일반·광고 알림 런타임 모두에 전달한다', () => {
  for (const variable of [
    'SLACK_ASSIGNEE_JG_PRIMARY',
    'SLACK_ASSIGNEE_JG_ADDITIONAL',
  ]) {
    const pattern = new RegExp(`${variable}:\\s*\\$\\{\\{\\s*vars\\.${variable}\\s*\\}\\}`, 'g');
    assert.equal([...monitorWorkflow.matchAll(pattern)].length, 4, `${variable} must reach four alert-producing steps`);
  }
});

test('쫀득바·크봉이·위성 담당자 변수는 기존 크봉 배너 담당자와 같은 env 블록에 전달된다', () => {
  const dir = new URL('../.github/workflows/', import.meta.url);
  const keys = ['SLACK_ASSIGNEE_JD_AWARENESS', 'SLACK_ASSIGNEE_BB_AWARENESS',
    'SLACK_ASSIGNEE_BB_VIRAL_VIDEO', 'SLACK_ASSIGNEE_SATELLITE_OVERRIDE'];
  for (const name of readdirSync(dir).filter((file) => file.endsWith('.yml'))) {
    const workflow = readFileSync(new URL(name, dir), 'utf8');
    const lines = workflow.split(/\r?\n/);
    for (const [i, line] of lines.entries()) {
      const marker = line.match(/^( +)SLACK_ASSIGNEE_BB_VIRAL_BANNER:/);
      if (!marker) continue;
      const env = lines.slice(i + 1).slice(0, keys.length).join('\n');
      for (const key of keys) assertAssigneeEnv(env, key, `${name}:${i + 1}: missing ${key}`);
    }
  }
});

test('소유 YouTube→인지광고 스레드 담당자 변수를 owner-channel 런타임에 전달한다', () => {
  // 소유 YouTube 제과 영상(맛피아 건물주)은 '인지 광고' 스레드로 라우팅되므로
  // owner-channel.yml이 jg·파인트 인지 담당자 변수를 넘겨야 other(황경원) 폴백을 막는다.
  for (const variable of [
    'SLACK_ASSIGNEE_JG_PRIMARY',
    'SLACK_ASSIGNEE_JG_ADDITIONAL',
    'SLACK_ASSIGNEE_P_AWARENESS',
  ]) {
    const pattern = new RegExp(`${variable}:\\s*\\$\\{\\{\\s*vars\\.${variable}\\s*\\}\\}`);
    assert.match(ownerChannelWorkflow, pattern);
  }
});

test('Meta 자동숨김 제외 계정 변수를 정기·수동 실행 모두에 전달한다', () => {
  const pattern = /META_AUTO_HIDE_EXCLUDED_IG_USER_IDS:\s*\$\{\{\s*vars\.META_AUTO_HIDE_EXCLUDED_IG_USER_IDS\s*\}\}/;
  assert.match(monitorWorkflow, pattern);
  assert.match(awarenessAutoHideWorkflow, pattern);
});

test('YouTube 인지광고 분류는 무료 Gemini 429를 피하도록 12 RPM 이하로 제한한다', () => {
  const monitorYoutubeAds = monitorWorkflow.match(
    /- name: Poll YouTube awareness ad comments[\s\S]*?GEMINI_REQUEST_INTERVAL_MS:\s*'(\d+)'/,
  );
  const backfillYoutubeAds = youtubeAdsBackfillWorkflow.match(
    /- name: Publish unseen YouTube awareness-ad alerts[\s\S]*?GEMINI_REQUEST_INTERVAL_MS:\s*'(\d+)'/,
  );
  assert.ok(monitorYoutubeAds, 'monitor YouTube ads Gemini interval missing');
  assert.ok(backfillYoutubeAds, 'backfill YouTube ads Gemini interval missing');
  assert.ok(Number(monitorYoutubeAds[1]) >= 5000, 'monitor YouTube ads must stay at or below 12 RPM');
  assert.ok(Number(backfillYoutubeAds[1]) >= 5000, 'backfill YouTube ads must stay at or below 12 RPM');
});

test('Gemini를 쓰는 모든 워크플로가 live와 bulk quota를 명시적으로 분리한다', () => {
  const workflowDir = new URL('../.github/workflows/', import.meta.url);
  const files = readdirSync(workflowDir).filter((name) => name.endsWith('.yml'));
  for (const name of files) {
    const source = readFileSync(new URL(name, workflowDir), 'utf8');
    const providers = (source.match(/LLM_PROVIDER:\s*gemini/g) || []).length;
    if (!providers) continue;
    const quotaClasses = (source.match(/GEMINI_QUOTA_CLASS:/g) || []).length;
    assert.equal(quotaClasses, providers, `${name}: every Gemini runtime must declare quota class`);
    if (name === 'monitor.yml' || name === 'youtube-owner-channel.yml') {
      assert.match(source, /GEMINI_QUOTA_CLASS:\s*\$\{\{[\s\S]*?'bulk'[\s\S]*?'live'[\s\S]*?\}\}/, `${name}: schedule/manual split missing`);
    } else {
      assert.equal((source.match(/GEMINI_QUOTA_CLASS:\s*bulk/g) || []).length, providers, `${name}: maintenance runs must be bulk`);
    }
  }
});

test('메인 감시는 예약 run 내부 15분 간격 4회 루프를 사용한다', () => {
  assert.match(monitorWorkflow, /timeout-minutes:\s*70/);
  assert.match(monitorWorkflow, /run:\s*node src\/monitor-loop\.js/);
  assert.match(monitorWorkflow, /MONITOR_CHAIN_RUN:\s*\$\{\{ inputs\.monitor_chain && 'true' \|\| 'false' \}\}/);
  assert.match(monitorWorkflow, /MONITOR_CHAIN_SMOKE:\s*\$\{\{ inputs\.monitor_chain_smoke && 'true' \|\| 'false' \}\}/);
  assert.match(monitorWorkflow, /MONITOR_CHAIN_FLOOR_RUN:\s*\$\{\{ inputs\.monitor_chain_floor && 'true' \|\| 'false' \}\}/);
  assert.match(monitorWorkflow, /MONITOR_CHAIN_ENABLED:\s*\$\{\{ \(github\.event_name == 'schedule' \|\| inputs\.monitor_chain\) && 'true' \|\| 'false' \}\}/);
  assert.match(monitorWorkflow, /MONITOR_LOOP_ITERATIONS:.*monitor_chain_smoke.*monitor_chain.*'4'.*'1'/);
  assert.match(monitorWorkflow, /MONITOR_LOOP_INTERVAL_MS:\s*'900000'/);
  assert.match(monitorWorkflow, /MONITOR_CHAIN_MAX_PER_DAY:.*'24'/);
  assert.match(monitorWorkflow, /MONITOR_CHAIN_FLOOR_MINUTES:.*'150'/);
  assert.match(monitorWorkflow, /MONITOR_CHAIN_FLOOR_MAX_PER_DAY:.*'12'/);
  assert.match(monitorWorkflow, /actions:\s*write/);
  assert.match(monitorWorkflow, /GH_TOKEN:\s*\$\{\{ secrets\.GITHUB_TOKEN \}\}/);
  assert.equal((monitorWorkflow.match(/_FORCE:\s*\$\{\{ github\.event_name == 'workflow_dispatch' && !inputs\.monitor_chain \}\}/g) || []).length, 4);
  assert.doesNotMatch(monitorWorkflow, /id:\s*intensive_gate/);
  assert.match(monitorWorkflow, /group:\s*negative-comment-monitor-production[\s\S]*cancel-in-progress:\s*false/);
  assert.match(monitorWorkflow, /cron:\s*'17 1-22\/3 \* \* \*'/);
  assert.match(monitorWorkflow, /cron:\s*'9,39 6-16 \* \* \*'/);
});

test('보류 댓글 공개는 메인 15분 루프에 실운영 설정으로 배선하고 별도 크론은 제거한다', () => {
  const monitorStep = monitorWorkflow.match(/run:\s*node src\/monitor-loop\.js[\s\S]*?(?=\n\s{6}- name:)/)?.[0] || '';
  assert.match(monitorStep, /HELD_REVIEW_CHANNELS:\s*\$\{\{\s*vars\.HELD_REVIEW_CHANNELS\s*\}\}/);
  assert.match(monitorStep, /HELD_REVIEW_DRY_RUN:\s*'false'/);
  assert.match(monitorStep, /HELD_REVIEW_MODEL:\s*gemini-3\.5-flash-lite/);
  assert.match(monitorStep, /HELD_REVIEW_LOOP_MAX_PAGES:\s*'1'/);
  assert.match(monitorStep, /YOUTUBE_OWNER_DEFAULT_PRODUCT_NAME:\s*JD/);
  assert.doesNotMatch(heldReviewWorkflow, /\bschedule:\s*\n/);
  assert.match(heldReviewWorkflow, /workflow_dispatch:/);
});

test('소유채널 pending-hide와 오탐 복원은 메인 15분 루프로 이동하고 단독 크론은 제거한다', () => {
  const monitorStep = monitorWorkflow.match(/run:\s*node src\/monitor-loop\.js[\s\S]*?(?=\n\s{6}- name:)/)?.[0] || '';
  assert.match(monitorStep, /YOUTUBE_OWNER_PENDING_HIDE_LOOP:\s*'true'/);
  assert.doesNotMatch(pendingHideWorkflow, /\bschedule:\s*\n/);
  assert.match(pendingHideWorkflow, /workflow_dispatch:/);
});

test('Anthropic 진단 실패는 일반 모니터 장애로 Slack에 발화하지 않는다', () => {
  assert.match(
    monitorWorkflow,
    /- name: Notify Slack on failure\s+#[\s\S]*?if:\s*\$\{\{ failure\(\) && !\(github\.event_name == 'workflow_dispatch' && inputs\.verify_anthropic\) \}\}/,
  );
});

test('소유채널 보조 실패는 건강 원장으로 2회 임계·24시간 쿨다운 후 알린다', () => {
  const source = readFileSync(new URL('../.github/workflows/youtube-owner-channel.yml', import.meta.url), 'utf8');
  assert.match(source, /name: Record owner-channel auxiliary outcome/);
  assert.match(source, /run: node src\/record-auxiliary-outcome\.js/);
  assert.match(source, /AUXILIARY_HEALTH_KEY: youtube_owner_channel/);
  assert.match(source, /AUXILIARY_FAILURE_THRESHOLD: '2'/);
  assert.match(source, /AUXILIARY_ALERT_COOLDOWN_HOURS: '24'/);
  assert.doesNotMatch(source, /run: node src\/notify-auxiliary-degraded\.js/);
});

test('하트비트는 하루 두 번을 유지하며 3시간 공백 임계를 전달한다', () => {
  assert.equal((heartbeatWorkflow.match(/- cron:/g) || []).length, 2);
  assert.match(heartbeatWorkflow, /HEARTBEAT_MAX_GAP_MINUTES:\s*\$\{\{ inputs\.max_gap_minutes \|\| '180' \}\}/);
  assert.match(heartbeatWorkflow, /HEARTBEAT_ALERT_COOLDOWN_HOURS:\s*'24'/);
  assert.match(heartbeatWorkflow, /SUPABASE_SERVICE_ROLE_KEY:\s*\$\{\{ secrets\.SUPABASE_SERVICE_ROLE_KEY \}\}/);
  assert.match(heartbeatWorkflow, /max_gap_minutes:/);
});

test('floor waiter는 production concurrency 밖에서 절대시각까지 대기한다', () => {
  assert.match(floorWakeWorkflow, /group:\s*negative-comment-monitor-floor-wake/);
  assert.match(floorWakeWorkflow, /cancel-in-progress:\s*true/);
  assert.doesNotMatch(floorWakeWorkflow, /group:\s*negative-comment-monitor-production/);
  assert.match(floorWakeWorkflow, /run:\s*node src\/monitor-floor-wake\.js/);
  assert.match(floorWakeWorkflow, /MONITOR_FLOOR_WAKE_AT:\s*\$\{\{ inputs\.wake_at \}\}/);
  assert.match(floorWakeWorkflow, /MONITOR_CHAIN_FLOOR_MAX_PER_DAY:.*'12'/);
  assert.match(floorWakeWorkflow, /actions:\s*write/);
});

test('바치케 기한부 담당자(PBACHI_OVERRIDE)는 PBACHI를 넘기는 모든 스텝에 동반된다', () => {
  // override가 빠진 스텝은 기한 중에도 기본 담당자(이재원)로 가버린다.
  const dir = new URL('../.github/workflows/', import.meta.url);
  for (const name of readdirSync(dir).filter((file) => file.endsWith('.yml'))) {
    const workflow = readFileSync(new URL(name, dir), 'utf8');
    assert.equal(
      assigneeEnvCount(workflow, 'SLACK_ASSIGNEE_PBACHI_OVERRIDE'),
      assigneeEnvCount(workflow, 'SLACK_ASSIGNEE_PBACHI'),
      `${name}: SLACK_ASSIGNEE_PBACHI_OVERRIDE must accompany SLACK_ASSIGNEE_PBACHI`,
    );
  }
});

test('바치케 협찬(파워채널/먹스타) 담당자(PBACHI_MUKSTAR)는 PBACHI를 넘기는 모든 스텝에 동반된다', () => {
  // 빠진 스텝은 먹스타 카드를 바치케 전담(이재원)으로 보낸다.
  const dir = new URL('../.github/workflows/', import.meta.url);
  for (const name of readdirSync(dir).filter((file) => file.endsWith('.yml'))) {
    const workflow = readFileSync(new URL(name, dir), 'utf8');
    // 크리에이터×상품 협찬 카드 규칙(떵개 바치케 → 김유진)도 같은 스텝에 동반돼야 카드가 새지 않는다.
    for (const key of ['SLACK_ASSIGNEE_PBACHI_MUKSTAR', 'SLACK_ASSIGNEE_PBACHI_VIRAL', 'SLACK_ASSIGNEE_SPONSORSHIP_CREATORS']) {
      assert.equal(
        assigneeEnvCount(workflow, key),
        assigneeEnvCount(workflow, 'SLACK_ASSIGNEE_PBACHI'),
        `${name}: ${key} must accompany SLACK_ASSIGNEE_PBACHI`,
      );
    }
    // 11-03 잘못 넣었다 되돌린 '바치케 협찬 전부' 슬롯은 다시 쓰지 않는다(사용자: 떵개 바치케만).
    assert.equal(assigneeEnvCount(workflow, 'SLACK_ASSIGNEE_PBACHI_SPONSORSHIP'), 0, `${name}: PBACHI_SPONSORSHIP 폐기`);
  }
});

test('15분 루프는 소유채널 빠른 감시를 켜고, 강한 모델은 빠른 감시 전용 변수로만 넘긴다', () => {
  const loopStep = monitorWorkflow.slice(
    monitorWorkflow.indexOf('run: node src/monitor-loop.js'),
    monitorWorkflow.indexOf('- name:', monitorWorkflow.indexOf('run: node src/monitor-loop.js')),
  );
  assert.match(loopStep, /YOUTUBE_OWNER_FAST_SCAN_LOOP:\s*'true'/);
  // 보류 누락 감시는 시작 시각이 있어야 켜진다(없으면 꺼짐) — HELD_REVIEW_CHANNELS와 같은 스텝에 있어야 한다.
  assert.match(loopStep, /YOUTUBE_OWNER_HOLD_WATCH_SINCE:\s*'\d{4}-\d{2}-\d{2}T[\d:]+Z'/);
  assert.match(loopStep, /HELD_REVIEW_CHANNELS:/);
  assert.match(loopStep, /YOUTUBE_OWNER_HOLD_ENFORCE:\s*'true'/);
  assert.match(loopStep, /YOUTUBE_OWNER_HOLD_DAILY_UNIT_CAP:\s*'1000'/);
  assert.match(loopStep, /YOUTUBE_OWNER_FAST_ESCALATION_MODEL:\s*gemini-/);
  // 같은 스텝의 핵심 수집(npm start) 판정을 바꾸지 않도록 일반 변수명은 루프 스텝에 두지 않는다.
  assert.doesNotMatch(loopStep, /^\s*OWNED_BRAND_ESCALATION_MODEL:/m);
});

// 11-05: quota 소진으로 08:42~17:00 정지 → 리셋 뒤 빠른 감시가 6시간만 봐서 10:21 부정 댓글을 놓칠 뻔했다.
test('소유채널 빠른 감시는 최근 12시간 이상을 본다(할당량 정지 뒤 따라잡기)', () => {
  const yml = readFileSync(new URL('../.github/workflows/monitor.yml', import.meta.url), 'utf8');
  const hours = Number(yml.match(/YOUTUBE_OWNER_FAST_LOOKBACK_HOURS: '(\d+)'/)?.[1]);
  assert.ok(hours >= 12, `lookback=${hours}`);
});

// 12-21: 틱톡·유튜브 인지광고 아침 확인이 감시 루프 뒤에 붙어 있어 루프(~50분)+틱톡(25~32분)이 70분 제한을
// 넘었다. 12-14~12-20 매일 틱톡 단계에서 잘려 하루 1회 확인이 한 번도 안 끝났고, 경고도 없었다.
test('인지광고 아침 확인은 감시 루프와 다른 job에서 단계 시간 제한·결과 기록과 함께 돈다', () => {
  const yml = monitorWorkflow.replace(/\r\n/g, '\n');
  const monitorStart = yml.indexOf('\n  monitor:\n');
  const adsStart = yml.indexOf('\n  awareness-ads:\n');
  assert.ok(monitorStart > 0 && adsStart > monitorStart, 'awareness-ads job must follow the monitor job');
  const monitorJob = yml.slice(monitorStart, adsStart);
  const adsJob = yml.slice(adsStart);
  for (const script of ['node src/tiktok-ads-run.js', 'node src/youtube-ads-run.js']) {
    assert.ok(!monitorJob.includes(script), `${script} must not share the 70-minute loop job`);
    assert.ok(adsJob.includes(script), `${script} must run in the awareness-ads job`);
  }
  assert.doesNotMatch(adsJob, /\n    needs:/, 'awareness-ads must run alongside the loop, not after it');
  const step = (name) => {
    const start = adsJob.indexOf(`- name: ${name}\n`);
    assert.ok(start >= 0, `missing step: ${name}`);
    const next = adsJob.indexOf('\n      - ', start + 1);
    return next < 0 ? adsJob.slice(start) : adsJob.slice(start, next);
  };
  const tiktok = step('Poll TikTok awareness ad comments');
  const youtube = step('Poll YouTube awareness ad comments');
  let stepBudget = 0;
  for (const poll of [tiktok, youtube]) {
    assert.match(poll, /continue-on-error:\s*true/);
    const minutes = Number(poll.match(/\n {8}timeout-minutes:\s*(\d+)/)?.[1]);
    assert.ok(minutes > 0, 'each ad poll needs its own step time limit');
    stepBudget += minutes;
  }
  const jobMinutes = Number(adsJob.match(/\n {4}timeout-minutes:\s*(\d+)/)?.[1]);
  assert.ok(stepBudget + 5 <= jobMinutes, `step limits ${stepBudget}m must leave room for recorders within ${jobMinutes}m`);
  assert.match(tiktok, /id:\s*tiktok_ads/);
  const concurrency = Number(tiktok.match(/TIKTOK_ADS_CONCURRENCY:\s*'(\d+)'/)?.[1]);
  assert.ok(concurrency >= 2 && concurrency <= 5, `TikTok comment/list concurrency=${concurrency}`);
  const tiktokRecord = step('Record TikTok Ads auxiliary outcome');
  assert.match(tiktokRecord, /if:\s*\$\{\{ always\(\) \}\}/);
  assert.match(tiktokRecord, /AUXILIARY_HEALTH_KEY:\s*tiktok_ads/);
  assert.match(tiktokRecord, /AUXILIARY_OUTCOME:\s*\$\{\{ steps\.tiktok_ads\.outcome \}\}/);
  const youtubeRecord = step('Record YouTube Ads auxiliary outcome');
  assert.match(youtubeRecord, /AUXILIARY_OUTCOME:\s*\$\{\{ steps\.youtube_ads\.outcome \}\}/);
  assert.ok(adsJob.indexOf('Record TikTok Ads auxiliary outcome') < adsJob.indexOf('Poll YouTube awareness ad comments'));
});
