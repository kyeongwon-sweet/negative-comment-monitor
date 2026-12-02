// 메인 감시(~45분)에서 돌리는 리마인드 정리 단계. 지난 '실제 숨김 미확인' 리마인드의 처리된 줄을
// '✅ 처리됨'으로, 전부 처리되면 메시지를 '처리 완료'로 바꾼다(죽은 '처리 카드' 링크 제거, 12-02).
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { loadModerationExecutionWatchdogConfig, refreshTrackedReminders } from './moderation-execution-watchdog.js';

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  refreshTrackedReminders(loadModerationExecutionWatchdogConfig())
    .then((summary) => console.log(`[moderation-reminder-refresh] ${JSON.stringify(summary)}`))
    // 보조 단계: 실패해도 메인 감시를 실패로 만들지 않는다(워치독 3시간 회차가 다시 정리).
    .catch((error) => console.error(`[moderation-reminder-refresh] ${error.message}`));
}
