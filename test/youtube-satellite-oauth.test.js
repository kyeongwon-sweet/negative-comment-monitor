import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildYouTubeOwnerAuthorizationUrl,
  resolveSatelliteChannel,
  YOUTUBE_OAUTH_ONLY_CHANNELS,
  YOUTUBE_SATELLITE_CHANNELS,
} from '../src/youtube-satellite-oauth.js';
import { YOUTUBE_OWNER_CHANNELS } from '../src/youtube-owner-channel.js';

test('위성 YouTube 9채널의 이름·핸들·공개 channel ID가 고유하다', () => {
  assert.equal(YOUTUBE_SATELLITE_CHANNELS.length, 9);
  assert.equal(new Set(YOUTUBE_SATELLITE_CHANNELS.map((row) => row.channelId)).size, 9);
  assert.equal(resolveSatelliteChannel('썰박스')?.handle, '@ssulbox-1');
  assert.equal(resolveSatelliteChannel('@whydontuknow2424')?.name, '이걸몰라?');
  assert.equal(resolveSatelliteChannel('잼얘박스')?.channelId, 'UCwd2ygf9KoW7t0HLSUBN-Zg');
});

test('OAuth URL은 offline consent·youtube.force-ssl·state를 고정한다', () => {
  const url = new URL(buildYouTubeOwnerAuthorizationUrl({
    clientId: 'client.apps.googleusercontent.com',
    redirectUri: 'http://127.0.0.1:53682',
    state: 'safe-state',
  }));
  assert.equal(url.origin, 'https://accounts.google.com');
  assert.equal(url.searchParams.get('access_type'), 'offline');
  assert.equal(url.searchParams.get('prompt'), 'consent');
  assert.equal(url.searchParams.get('scope'), 'https://www.googleapis.com/auth/youtube.force-ssl');
  assert.equal(url.searchParams.get('state'), 'safe-state');
});

test('라라스윗 공식 채널은 OAuth 등록만 되고 전체 감시 채널 목록에는 들어가지 않는다', () => {
  assert.equal(resolveSatelliteChannel('라라스윗')?.channelId, 'UCX2I_BgPbOaiKnXjMu_M5aQ');
  assert.equal(resolveSatelliteChannel('@lalasweet_icecream')?.name, '라라스윗');
  const monitored = new Set(YOUTUBE_OWNER_CHANNELS.map((row) => row.channelId));
  for (const row of YOUTUBE_OAUTH_ONLY_CHANNELS) assert.equal(monitored.has(row.channelId), false);
});
