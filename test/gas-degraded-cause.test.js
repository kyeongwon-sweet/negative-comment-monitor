import test from 'node:test';
import assert from 'node:assert/strict';
import { fetchTargets } from '../src/gas.js';
import { gasDegradedCauseLine } from '../src/run.js';

const CFG = { gasWebAppUrl: 'https://script.google.com/macros/s/x/exec', gasVerifyToken: 't', gasFetchRetries: 1 };

// 12-02 실물 형태: 앞에 긴 <script>(ppConfig)가 있고 원인 문장은 뒤 body에 있다.
const REAL_PAGE = `<!DOCTYPE html><html><head><script nonce="n">window['ppConfig'] = {productName: 'abc', heartbeatRate: 0.5};(function(){'use strict';function k(a){var b=0;return function(){return b<a.length}}})();${'x'.repeat(500)}</script><title>오류</title><style>body {background-color:#fff}</style></head><body><div style="margin:auto"><div style="font-size:12px">Error: 필수 헤더 누락: 업로드일(&#39;Code&#39; 파일, 2062행)</div></div></body></html>`;

test('fetchTargets: 앞에 긴 script가 있는 실제 GAS 오류 페이지에서도 원인 문장을 뽑는다', async () => {
  const fetchImpl = async () => ({ ok: true, text: async () => REAL_PAGE });
  await assert.rejects(
    () => fetchTargets(CFG, fetchImpl),
    (e) => /Error: 필수 헤더 누락: 업로드일\('Code' 파일, 2062행\)/.test(e.message) && !/ppConfig/.test(e.message),
  );
});

test('gasDegradedCauseLine: 헤더 누락이면 원인+어느 열 제목을 되돌릴지 안내', () => {
  const line = gasDegradedCauseLine("GAS가 JSON 대신 오류 페이지 반환(시트 헤더 누락 등 스크립트 오류 가능): Error: 필수 헤더 누락: 업로드일('Code' 파일, 2062행)");
  assert.match(line, /원인: `Error: 필수 헤더 누락: 업로드일/);
  assert.match(line, /\*업로드일\* 열 제목/);
});

test('gasDegradedCauseLine: 다른 오류는 원인만, 원인 없으면 빈 문자열', () => {
  const other = gasDegradedCauseLine('GAS HTTP 500: boom');
  assert.match(other, /원인: `GAS HTTP 500: boom`/);
  assert.doesNotMatch(other, /열 제목/);
  assert.equal(gasDegradedCauseLine(''), '');
  assert.equal(gasDegradedCauseLine(undefined), '');
});
