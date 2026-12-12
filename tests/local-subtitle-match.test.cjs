const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { findMatchingLocalSubtitle } = require('../electron/local-subtitle-match.cjs');

function makeTempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lilac-local-sub-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('matches next episode across CRC32, Korean episode labels, season tags and custom patterns', t => {
  const dir = makeTempDir(t);
  const subsPlease1 = path.join(dir, '[SubsPlease] Frieren - 01 (1080p) [1234ABCD].ass');
  const subsPlease2 = path.join(dir, '[SubsPlease] Frieren - 02 (1080p) [DEADBEEF].ass');
  const erai2 = path.join(dir, '[Erai-raws] Frieren - 02 [1080p].ass');
  const ncop = path.join(dir, '[SubsPlease] Frieren - NCOP 02 (1080p) [CAFEBABE].ass');
  for (const file of [subsPlease1, subsPlease2, erai2, ncop]) fs.writeFileSync(file, '');

  assert.equal(findMatchingLocalSubtitle({ basePath: subsPlease1, fromEpisode: 1, targetEpisode: 2 }), subsPlease2);

  const kr1 = path.join(dir, '약사의 혼잣말 1화.smi');
  const kr2 = path.join(dir, '약사의 혼잣말 2화.smi');
  fs.writeFileSync(kr1, '');
  fs.writeFileSync(kr2, '');
  assert.equal(findMatchingLocalSubtitle({ basePath: kr1, fromEpisode: 1, targetEpisode: 2 }), kr2);

  const s1e3 = path.join(dir, 'Show S01E03.srt');
  const s2e3 = path.join(dir, 'Show S02E03.srt');
  const s2e4 = path.join(dir, 'Show S02E04.srt');
  const s1e4 = path.join(dir, 'Show S01E04.srt');
  for (const file of [s1e3, s2e3, s2e4, s1e4]) fs.writeFileSync(file, '');
  assert.equal(findMatchingLocalSubtitle({ basePath: s2e3, fromEpisode: 3, targetEpisode: 4 }), s2e4);
  assert.equal(findMatchingLocalSubtitle({ basePath: s1e3, fromEpisode: 3, targetEpisode: 4 }), s1e4);

  const custom1 = path.join(dir, 'Alpha 01 custom.vtt');
  const custom2 = path.join(dir, 'Alpha 02 custom.vtt');
  fs.writeFileSync(custom1, '');
  fs.writeFileSync(custom2, '');
  assert.equal(findMatchingLocalSubtitle({ basePath: custom1, fromEpisode: 1, targetEpisode: 2 }), custom2);
});

test('prefers matching extension/language suffix and returns null cleanly when missing', t => {
  const dir = makeTempDir(t);
  const ko1 = path.join(dir, 'Anime - 01.ko.ass');
  const ko2Srt = path.join(dir, 'Anime - 02.ko.srt');
  const ko2Ass = path.join(dir, 'Anime - 02.ko.ass');
  const en2Ass = path.join(dir, 'Anime - 02.en.ass');
  for (const file of [ko1, ko2Srt, ko2Ass, en2Ass]) fs.writeFileSync(file, '');

  assert.equal(findMatchingLocalSubtitle({ basePath: ko1, fromEpisode: 1, targetEpisode: 2 }), ko2Ass);
  assert.equal(findMatchingLocalSubtitle({ basePath: ko1, fromEpisode: 1, targetEpisode: 99 }), null);
  assert.equal(findMatchingLocalSubtitle({ basePath: path.join(dir, 'missing', '01.ass'), fromEpisode: 1, targetEpisode: 2 }), null);
  assert.equal(findMatchingLocalSubtitle({ basePath: ko1, fromEpisode: 1, targetEpisode: null }), null);
});

test('ensureSubtitle auto-attaches matched local subtitle on next episode and falls back quietly if missing', async () => {
  const appSource = fs.readFileSync(path.resolve(__dirname, '../src/app.js'), 'utf8');
  const ensure = appSource.slice(
    appSource.indexOf('async function ensureSubtitle('),
    appSource.indexOf('// No Korean subtitle anywhere', appSource.indexOf('async function ensureSubtitle('))
  );

  const attached = [], toasts = [], elements = {};
  const $ = selector => (elements[selector] ||= { classList: { add() {}, remove() {} }, textContent: '' });

  // Case 1: Matching local subtitle found -> attached directly, no online lookup
  let onlineCalls = 0;
  const ctxFound = {
    $, localStorage: { getItem: () => 'reanime' }, playbackRequestId: 1, currentSubtitle: null,
    currentPlaybackContext: { episode: { provider: 'reanime' }, localSubtitlePath: 'C:/subs/ep01.ass', localSubtitleEpisode: 1 },
    subtitleStoreKey: () => 'ep2', prefersAiSubtitle: () => false, autoTranslateProvider: () => null,
    attachSubtitle: (url, label, options) => attached.push({ url, label, options }),
    toast: msg => toasts.push(msg),
    onlineSubtitleFor: async () => { onlineCalls++; return null; },
    koreanSearchFor: () => ({ wait: async () => null, settled: () => true }),
    autoTranslate: async () => false,
    renderSubtitleTracks: () => {},
    window: {
      lilac: {
        savedSubtitles: async () => [],
        findNextLocalSubtitle: async ({ basePath, fromEpisode, targetEpisode }) => {
          assert.equal(basePath, 'C:/subs/ep01.ass');
          assert.equal(fromEpisode, 1);
          assert.equal(targetEpisode, 2);
          return { path: 'userData/ep02.vtt', url: 'file:///ep02.vtt', assUrl: 'file:///ep02.ass', assPath: 'userData/ep02.ass', fonts: [], originalPath: 'C:/subs/ep02.ass', fileName: 'ep02.ass' };
        }
      }
    }
  };
  vm.createContext(ctxFound);
  vm.runInContext(ensure, ctxFound);
  assert.equal(await ctxFound.ensureSubtitle(null, 'Show', 2), true);
  assert.equal(attached.length, 1);
  assert.equal(attached[0].label, '사용자 자막');
  assert.equal(attached[0].options.source, 'user');
  assert.equal(ctxFound.currentPlaybackContext.localSubtitlePath, 'C:/subs/ep02.ass');
  assert.equal(ctxFound.currentPlaybackContext.localSubtitleEpisode, 2);
  assert.equal(onlineCalls, 0);

  // Case 2: No matching local subtitle -> falls back cleanly and updates status quietly when nothing else found
  const ctxMissing = {
    $, localStorage: { getItem: () => 'reanime' }, playbackRequestId: 1, currentSubtitle: null,
    currentPlaybackContext: { episode: { provider: 'linkkf' }, localSubtitlePath: 'C:/subs/ep01.ass', localSubtitleEpisode: 1 },
    subtitleStoreKey: () => 'ep3', prefersAiSubtitle: () => false, autoTranslateProvider: () => null,
    attachSubtitle: () => {},
    toast: msg => toasts.push(msg),
    onlineSubtitleFor: async () => null, subtitleSearchAnime: () => ({}), setTimeout, clearTimeout, Date,
    koreanSourceOf: () => '', KOREAN_SLOW_SITES: ['ohli24', 'linkani', 'linkkf'],
    autoTranslate: async () => false, trackProvider: () => false, isKoreanTrack: () => false,
    renderSubtitleTracks: () => {},
    window: {
      lilac: {
        savedSubtitles: async () => [],
        findNextLocalSubtitle: async () => null,
        tmdbKey: async () => ({ key: 'ok' })
      }
    }
  };
  vm.createContext(ctxMissing);
  vm.runInContext(ensure, ctxMissing);
  assert.equal(await ctxMissing.ensureSubtitle(null, 'Show', 3), false);
  assert.match(elements['#subtitleState'].textContent, /같은 폴더에서 이 회차의 자막 파일을 찾지 못했어요/);
  assert.ok(toasts.some(msg => /다음 화 자막 파일을 찾지 못했어요/.test(msg)));
});
