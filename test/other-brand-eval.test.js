import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { AD_TARGETS, CONTROL_CASES, loadAdOtherBrandAlerts, runOtherBrandEval, verdict } from '../scripts/other-brand-eval.mjs';

test('판정 라벨: 사람 판단 카드는 review, 그 밖의 알림은 hide, 정상은 keep', () => {
  assert.equal(verdict({ alert: true, category: '타 브랜드 언급', humanReviewOnly: true }), 'review');
  assert.equal(verdict({ alert: true, category: '경쟁품 비교' }), 'hide');
  assert.equal(verdict({ alert: false, category: '정상댓글' }), 'keep');
  assert.equal(verdict(null), 'none');
});

test('운영과 같은 광고 스코프로 판정하고, 정상이어야 할 대조 문장이 걸리면 표시한다', async () => {
  assert.equal(AD_TARGETS.youtube_ads.ownedChannelBrandHostilityScope, true);
  assert.equal(AD_TARGETS.meta_ads.ownedChannelBrandHostilityScope, undefined);
  for (const target of Object.values(AD_TARGETS)) assert.equal(target.awarenessAdScope, true);
  const scopes = [];
  const classifier = async (items) => {
    scopes.push(items.map((item) => `${item.awarenessAdScope}/${item.ownedChannelBrandHostilityScope === true}`));
    return items.map((item) => (item.text.includes('메로나 먹지')
      ? { alert: true, category: '경쟁품 비교', reason: '깎아내림', priority: 'normal' }
      : item.text.includes('올때 메로나')
        ? { alert: true, category: '타 브랜드 언급', reason: '이름만', priority: 'normal' }
        : { alert: false, category: '정상', reason: '', priority: 'normal' }));
  };
  const { rows, controlFlags } = await runOtherBrandEval([
    { id: '1', source: 'youtube_ads', text: '이거 살 바엔 메로나 먹지' },
    { id: '2', source: 'meta_ads', text: '올때 메로나' },
    { id: 'c', source: 'meta_ads', text: CONTROL_CASES[0].text, control: true },
  ], { geminiKey: 'k', ownedBrandEscalationModel: '' }, classifier);
  assert.deepEqual(rows.map((row) => `${row.id}:${row.got}`), ['1:hide', '2:review', 'c:keep']);
  assert.equal(controlFlags.length, 0);
  assert.deepEqual(scopes, [['true/true'], ['true/false', 'true/false']]);
});

test('광고 알림은 읽기 전용으로 경쟁품 비교·타 브랜드 언급만, 본문 있는 광고 출처만 읽는다', async () => {
  const requested = [];
  const fetchImpl = async (url, init) => {
    requested.push({ url: String(url), method: init?.method || 'GET' });
    return { ok: true, json: async () => [
      { id: 1, source: 'youtube_ads', comment_text: '올때 메로나' },
      { id: 2, source: 'meta_ads', comment_text: '  ' },
      { id: 3, source: null, comment_text: '협찬 글' },
    ] };
  };
  const rows = await loadAdOtherBrandAlerts({ SUPABASE_URL: 'https://db.example', SUPABASE_SERVICE_ROLE_KEY: 'k' }, { days: 60, now: Date.parse('2026-12-21T00:00:00Z') }, fetchImpl);
  assert.deepEqual(rows.map((row) => row.id), [1]);
  assert.equal(requested.length, 1);
  assert.equal(requested[0].method, 'GET');
  // URLSearchParams는 공백을 '+'로 보낸다(운영 코드와 같은 방식, PostgREST가 공백으로 읽는다).
  const params = new URL(requested[0].url).searchParams;
  assert.equal(params.get('category'), 'in.("경쟁품 비교","타 브랜드 언급")');
  assert.equal(params.get('alerted_at'), 'gte.2026-10-22T00:00:00.000Z');
  assert.equal(params.get('source'), 'in.(youtube_ads,meta_ads,tiktok_ads)');
});

test('평가 워크플로: 타 브랜드 평가는 선택 입력으로만 돌고 운영과 같은 모델을 쓴다', () => {
  const workflow = readFileSync(new URL('../.github/workflows/owned-policy-eval.yml', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  assert.match(workflow, /other_brand:\n\s+description:[^\n]*\n\s+required: false\n\s+type: boolean\n\s+default: false/);
  assert.match(workflow, /- name: Run golden-set eval\n\s+if: \$\{\{ !inputs\.other_brand \}\}/);
  assert.match(workflow, /- name: Run ad other-brand split eval\n\s+if: \$\{\{ inputs\.other_brand \}\}\n\s+run: node scripts\/other-brand-eval\.mjs/);
  const step = workflow.slice(workflow.indexOf('- name: Run ad other-brand split eval'));
  assert.match(step, /GEMINI_MODEL: \$\{\{ inputs\.weak_model \|\| 'gemini-3\.1-flash-lite' \}\}/);
  assert.match(step, /OWNED_BRAND_ESCALATION_MODEL: \$\{\{ inputs\.escalation_model \|\| 'gemini-3\.5-flash-lite' \}\}/);
  assert.match(workflow, /permissions:\n\s+contents: read/);
});
