const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');

const source = fs.readFileSync(path.join(__dirname, '../src/player.js'), 'utf8');
function section(start, end) {
  const first = source.indexOf(start), last = source.indexOf(end, first);
  assert.ok(first >= 0 && last > first, `Missing player section: ${start}`);
  return source.slice(first, last);
}
function classList(...initial) {
  const values = new Set(initial);
  return { contains: value => values.has(value), add: value => values.add(value), remove: value => values.delete(value), toggle(value, on) { on ? values.add(value) : values.delete(value); } };
}
function setup() {
  const events = {}, timers = new Map(), storage = new Map();
  let timerId = 0, now = 0;
  const player = { classList: classList('controls-visible'), contains: () => false, clientWidth: 2100, clientHeight: 900,
    addEventListener: (name, fn) => { events[`player:${name}`] = fn; } };
  const video = { playbackRate: 1.5, paused: false, ended: false, style: {}, playCount: 0, pauseCount: 0,
    play() { this.paused = false; this.playCount++; return Promise.resolve(); },
    pause() { this.paused = true; this.pauseCount++; events['video:pause']?.(); },
    addEventListener: (name, fn) => { events[`video:${name}`] = fn; } };
  const indicator = { classList: classList('hidden') }, stage = { style: {} };
  for (const target of [video, player, stage]) {
    const captures = new Set();
    target.setPointerCapture = id => captures.add(id); target.hasPointerCapture = id => captures.has(id);
    target.releasePointerCapture = id => { captures.delete(id); events['player:lostpointercapture']?.({ pointerId: id }); };
  }
  const document = { body: { classList: classList('player-mode') }, activeElement: { tagName: 'BODY', matches: () => false }, addEventListener: (name, fn) => { events[name] = fn; } };
  const context = vm.createContext({ document, window: { addEventListener: (name, fn) => { events[name] = fn; } },
    $: selector => ({ '#video': video, '#immersivePlayer': player, '#playerSpeedBoost': indicator, '#videoStage': stage }[selector]), $$: () => [],
    localStorage: { getItem: key => storage.get(key) ?? null, setItem: (key, value) => storage.set(key, value) },
    playerLocked: false, playerSettingsOpen: () => false, showPlayerControls: () => {},
    setTimeout(fn, ms) { const id = ++timerId; timers.set(id, { fn, at: now + ms }); return id; }, clearTimeout: id => timers.delete(id) });
  vm.runInContext(section('// Delay the short-press', '// Outside the player'), context);
  const key = (repeat = false) => ({ key: ' ', code: 'Space', repeat, preventDefault() { this.prevented = true; } });
  const pointer = (overrides = {}) => ({ pointerType: 'mouse', pointerId: 7, button: 0, buttons: 1, isPrimary: true, target: video, detail: 1,
    preventDefault() { this.prevented = true; }, stopImmediatePropagation() { this.stopped = true; }, ...overrides });
  const advance = ms => { now += ms; for (const [id, timer] of [...timers]) if (timer.at <= now) { timers.delete(id); timer.fn(); } };
  return { context, video, player, indicator, events, storage, stage, key, pointer, advance, document };
}

test('short Space press toggles once on release despite repeated keydown', () => {
  const h = setup(); h.context.handlePlayerKey(h.key());
  h.advance(100); h.context.handlePlayerKey(h.key(true));
  assert.equal(h.video.pauseCount, 0);
  h.events.keyup(h.key()); h.events.keyup(h.key());
  assert.equal(h.video.pauseCount, 1);
  h.context.handlePlayerKey(h.key()); h.advance(100); h.events.keyup(h.key());
  assert.equal(h.video.playCount, 1);
});

test('holding Space boosts to 2x and restores the previous rate without pausing or saving it', () => {
  const h = setup(); h.context.handlePlayerKey(h.key()); h.advance(399);
  assert.equal(h.video.playbackRate, 1.5);
  h.advance(1); h.context.handlePlayerKey(h.key(true));
  assert.equal(h.video.playbackRate, 2);
  assert.equal(h.indicator.classList.contains('hidden'), false);
  h.events.keyup(h.key());
  assert.equal(h.video.playbackRate, 1.5); assert.equal(h.video.pauseCount, 0);
  assert.equal(h.indicator.classList.contains('hidden'), true); assert.equal(h.storage.size, 0);
});

test('focus loss, hidden window, pause and media replacement cancel a hold', () => {
  for (const name of ['blur', 'visibilitychange', 'video:pause', 'video:ended', 'video:emptied', 'video:loadstart']) {
    const h = setup(); h.context.handlePlayerKey(h.key()); h.advance(400); h.document.hidden = true;
    h.events[name](); h.events.keyup(h.key());
    assert.equal(h.video.playbackRate, 1.5, name); assert.equal(h.video.pauseCount, 0, name);
  }
  const h = setup(); h.context.handlePlayerKey(h.key()); h.events.blur(); h.advance(500);
  assert.equal(h.video.playbackRate, 1.5); h.events.keyup(h.key()); assert.equal(h.video.pauseCount, 0);
});

test('settings, text inputs and modified Space retain their native behavior', () => {
  for (const configure of [h => { h.context.playerSettingsOpen = () => true; }, h => { h.document.activeElement = { tagName: 'INPUT', type: 'text' }; }, h => { h.document.activeElement.isContentEditable = true; }]) {
    const h = setup(); configure(h); const event = h.key(); h.context.handlePlayerKey(event); h.advance(500); h.events.keyup(event);
    assert.equal(event.prevented, undefined); assert.equal(h.video.playbackRate, 1.5); assert.equal(h.video.pauseCount, 0);
  }
  const h = setup(), event = { ...h.key(), ctrlKey: true }; h.context.handlePlayerKey(event); h.advance(500);
  assert.equal(event.prevented, undefined); assert.equal(h.video.playbackRate, 1.5);
});

test('a manually selected speed during a boost is kept', () => {
  const h = setup(); h.context.handlePlayerKey(h.key()); h.advance(400); h.video.playbackRate = 1.25; h.events.keyup(h.key());
  assert.equal(h.video.playbackRate, 1.25);
});

test('holding the left mouse button boosts on video and blank picture areas, then restores on release', () => {
  for (const targetName of ['video', 'stage', 'player']) {
    const h = setup(), event = h.pointer({ target: h[targetName] }); h.events['player:pointerdown'](event);
    assert.equal(h[targetName].hasPointerCapture(7), true); h.advance(399); assert.equal(h.video.playbackRate, 1.5);
    h.advance(1); assert.equal(h.video.playbackRate, 2); assert.equal(h.indicator.classList.contains('hidden'), false);
    h.events.pointerup(h.pointer({ target: {}, buttons: 0 }));
    assert.equal(h.video.playbackRate, 1.5); assert.equal(h.video.pauseCount, 0); assert.equal(h.storage.size, 0);
    assert.equal(h[targetName].hasPointerCapture(7), false); assert.equal(h.indicator.classList.contains('hidden'), true);
  }
});

test('short mouse clicks keep the existing controls toggle; long releases do not toggle it', () => {
  for (const duration of [100, 500]) {
    const h = setup(), appSource = fs.readFileSync(path.join(__dirname, '../src/app.js'), 'utf8');
    h.context.controlsTimer = null; h.context.showPlayerControls = () => h.player.classList.add('controls-visible');
    const first = appSource.indexOf("$('#video').addEventListener('click'");
    vm.runInContext(appSource.slice(first, appSource.indexOf('\n', first)), h.context);
    h.events['player:pointerdown'](h.pointer()); h.advance(duration); h.events.pointerup(h.pointer({ buttons: 0 }));
    const click = h.pointer(); h.events['player:click'](click); if (!click.stopped) h.events['video:click'](click);
    assert.equal(h.player.classList.contains('controls-visible'), duration >= 400);
    assert.equal(h.video.pauseCount, 0); assert.equal(h.video.playbackRate, 1.5);
  }
});

test('controls, right click, touch, paused media, locks and open settings never start mouse boost', () => {
  for (const configure of [h => h.pointer({ target: {} }), h => h.pointer({ button: 2 }), h => h.pointer({ pointerType: 'touch' }),
    h => { h.video.paused = true; return h.pointer(); }, h => { h.context.playerLocked = true; return h.pointer(); },
    h => { h.context.playerSettingsOpen = () => true; return h.pointer(); }]) {
    const h = setup(); h.events['player:pointerdown'](configure(h)); h.advance(500);
    assert.equal(h.video.playbackRate, 1.5); assert.equal(h.video.hasPointerCapture(7), false);
  }
});

test('mouse hold restores on cancellation, capture loss, missing button, focus loss and media replacement', () => {
  for (const name of ['pointercancel', 'player:lostpointercapture', 'pointermove', 'blur', 'visibilitychange', 'video:pause', 'video:emptied']) {
    const h = setup(); h.events['player:pointerdown'](h.pointer()); h.advance(400); h.document.hidden = true;
    h.events[name](h.pointer({ buttons: 0 }));
    assert.equal(h.video.playbackRate, 1.5, name); assert.equal(h.indicator.classList.contains('hidden'), true, name);
    h.events.pointerup(h.pointer({ buttons: 0 })); assert.equal(h.video.pauseCount, 0);
  }
});

test('keyboard and mouse releases cannot end each other’s active hold', () => {
  const mouse = setup(); mouse.events['player:pointerdown'](mouse.pointer()); mouse.advance(400);
  mouse.context.handlePlayerKey(mouse.key()); mouse.events.keyup(mouse.key()); assert.equal(mouse.video.playbackRate, 2);
  mouse.events.pointerup(mouse.pointer({ pointerId: 8 })); assert.equal(mouse.video.playbackRate, 2);
  mouse.events.pointerup(mouse.pointer()); assert.equal(mouse.video.playbackRate, 1.5);
  const keyboard = setup(); keyboard.context.handlePlayerKey(keyboard.key()); keyboard.advance(400);
  keyboard.events['player:pointerdown'](keyboard.pointer()); keyboard.events.pointerup(keyboard.pointer()); assert.equal(keyboard.video.playbackRate, 2);
  keyboard.events.keyup(keyboard.key()); assert.equal(keyboard.video.playbackRate, 1.5);
});

test('a fresh click after a cancelled mouse hold works and a manually changed speed is kept', () => {
  const h = setup(); h.events['player:pointerdown'](h.pointer()); h.advance(400); h.video.playbackRate = 3;
  h.events.blur(); assert.equal(h.video.playbackRate, 3);
  h.events['player:pointerdown'](h.pointer()); h.advance(100); h.events.pointerup(h.pointer());
  const click = h.pointer(); h.events['player:click'](click); assert.equal(click.stopped, undefined); assert.equal(h.video.playbackRate, 3);
});

test('speed shortcuts reach 3x and 4x, respect the upper limit and step back', () => {
  const h = setup(), speed = { value: '2' }, originalSelect = h.context.$;
  h.context.$ = selector => selector === '#speed' ? speed : originalSelect(selector);
  h.context.toast = () => {};
  const appSource = fs.readFileSync(path.join(__dirname, '../src/app.js'), 'utf8');
  vm.runInContext(appSource.match(/const SPEED_OPTIONS=\[[^\]]+\];/)[0], h.context);
  h.video.playbackRate = 2;
  for (const [key, expected] of [[']', 3], [']', 4], [']', 4], ['[', 3], ['[', 2]]) {
    h.context.handlePlayerKey({ key });
    assert.equal(h.video.playbackRate, expected); assert.equal(speed.value, String(expected));
  }
});

test('3x and 4x settings persist in the playback select and default slider', () => {
  const h = setup(), originalSelect = h.context.$;
  const $html = require('cheerio').load(fs.readFileSync(path.join(__dirname, '../src/index.html'), 'utf8'));
  const buttons = $html('#psSpeeds button').map((_, node) => ({ dataset: { speed: $html(node).attr('data-speed') } })).get();
  const elements = { '#speed': { value: '1' }, '#defaultSpeed': { value: '4' }, '#speedLabel': { textContent: '' } };
  h.context.$ = selector => elements[selector] || originalSelect(selector);
  h.context.$$ = () => buttons; h.context.syncPlayerSettingsUI = () => {};
  const appSource = fs.readFileSync(path.join(__dirname, '../src/app.js'), 'utf8');
  vm.runInContext(appSource.match(/const SPEED_OPTIONS=\[[^\]]+\];/)[0], h.context);
  vm.runInContext(section("$$('#psSpeeds button').forEach(button => button.onclick", "$('#previousEpisode').onclick"), h.context);
  for (const speed of [3, 4]) {
    buttons.find(button => Number(button.dataset.speed) === speed).onclick();
    assert.equal(h.video.playbackRate, speed); assert.equal(h.storage.get('defaultSpeed'), String(speed));
    assert.equal(elements['#speed'].value, String(speed)); assert.equal(elements['#speedLabel'].textContent, `${speed.toFixed(2)}x`);
    assert.ok($html(`#speed option[value="${speed}"]`).length);
    assert.ok(Number(elements['#defaultSpeed'].value) <= Number($html('#defaultSpeed').attr('max')));
    h.context.handlePlayerKey(h.key()); h.advance(400); h.events.keyup(h.key());
    assert.equal(h.video.playbackRate, speed); assert.equal(h.storage.get('defaultSpeed'), String(speed));
  }
});

test('aspect presets stretch within their ratio; fill uses all of an ultrawide window', () => {
  const h = setup(); vm.runInContext(section('const PLAYER_ASPECTS', 'new ResizeObserver(applyPlayerAspect)'), h.context);
  for (const [aspect, width, height, fit] of [['original', 2100, 900, 'contain'], ['21:9', 2100, 900, 'fill'], ['16:9', 1600, 900, 'fill'], ['4:3', 1200, 900, 'fill'], ['fill', 2100, 900, 'fill'], ['invalid', 2100, 900, 'contain']]) {
    h.storage.set('playerAspect', aspect); h.context.applyPlayerAspect();
    assert.ok(Math.abs(parseFloat(h.stage.style.width) - width) < 0.001); assert.ok(Math.abs(parseFloat(h.stage.style.height) - height) < 0.001);
    assert.equal(parseFloat(h.stage.style.left), (2100 - width) / 2); assert.equal(h.video.style.objectFit, fit);
  }
  h.storage.set('playerAspect', '21:9'); h.player.clientWidth = 600; h.player.clientHeight = 500; h.context.applyPlayerAspect();
  assert.equal(parseFloat(h.stage.style.width), 600); assert.ok(Math.abs(parseFloat(h.stage.style.height) - 600 * 9 / 21) < 0.001);
});

test('VTT dialogue uses a full-width centered box and retains sync and top placement', () => {
  const h = setup(), cues = [{ startTime: 1, endTime: 3 }, { startTime: 2, endTime: 4, lilacTop: true }];
  h.video.textTracks = [{ cues }]; h.context.flattenVttCues = () => {}; h.context.vttBaseline = () => 85;
  vm.runInContext(section('function applyVttLayout()', '// Android subtitle source chips'), h.context);
  h.storage.set('subtitleSync', '500'); h.context.applyVttLayout(); h.context.applyVttLayout();
  for (const cue of cues) { assert.equal(cue.size, 100); assert.equal(cue.position, 50); assert.equal(cue.positionAlign, 'center'); assert.equal(cue.align, 'center'); }
  assert.equal(cues[0].startTime, 1.5); assert.equal(cues[0].line, 85); assert.equal(cues[0].lineAlign, 'end');
  assert.equal(cues[1].line, 5); assert.equal(cues[1].lineAlign, 'start');
});

test('subtitle sync accepts large positive and negative values without the old 5-second cap', () => {
  const h = setup(), offsets = [], cue = { startTime: 120, endTime: 125 };
  h.video.textTracks = [{ cues: [cue] }]; h.context.flattenVttCues = () => {}; h.context.vttBaseline = () => 85;
  h.context.setSubtitleSetting = (key, value) => h.storage.set(key, String(value));
  h.context.toast = () => {};
  h.context.window.LilacAss = { setOffset: value => offsets.push(value) };
  vm.runInContext(section('function applyVttLayout()', '// Android subtitle source chips'), h.context);
  vm.runInContext(section('function setSubtitleSync(', '// VTT placement and sync'), h.context);
  assert.equal(h.context.setSubtitleSync(90000), true); assert.equal(cue.startTime, 210); assert.equal(offsets.at(-1), 90000);
  assert.equal(h.context.setSubtitleSync(-90000), true); assert.equal(cue.startTime, 30); assert.equal(offsets.at(-1), -90000);
  assert.equal(h.context.setSubtitleSync(Infinity), false); assert.equal(h.context.setSubtitleSync(''), false); assert.equal(cue.startTime, 30);
  h.context.setSubtitleSync(5500);
  h.context.handlePlayerKey({ key: 'x', code: 'KeyX', preventDefault() {} });
  assert.equal(h.storage.get('subtitleSync'), '6000');
});

test('PIP wraps long Korean and unspaced Japanese text, including explicit newlines', () => {
  const h = setup(); vm.runInContext(section('function vttLines(', '// VTT cues drawn'), h.context);
  const ctx = { measureText: value => ({ width: [...value].length * 10 }) };
  for (const text of ['아주 긴 대사가 창 너비를 넘어도 잘리지 않습니다', '空白のないとても長い字幕も折り返します', '<i>첫째 줄</i>\n둘째 줄 &amp; 마지막']) {
    const lines = h.context.vttLines(ctx, text, 80);
    assert.ok(lines.length > 1); assert.ok(lines.every(line => ctx.measureText(line).width <= 80));
  }
});

test('ASS canvas follows stretched video bounds and returns to the original bounds', async () => {
  const rendererSource = fs.readFileSync(path.join(__dirname, '../src/ass-renderer.js'), 'utf8').replace(/^import JASSUB[^\n]*\n/m, '');
  const created = [], video = { style: { objectFit: 'fill' }, clientWidth: 2100, clientHeight: 900, offsetLeft: 0, offsetTop: 0 };
  class Renderer {
    constructor() { this.ready = Promise.resolve(); this._canvas = { style: {} }; created.push(this); }
    _getElementBoundingBox() { return { x: 250, y: 0, width: 1600, height: 900 }; }
    async resize() { this.bounds = this._getElementBoundingBox(video, 1920, 1080); }
    async destroy() { this.destroyed = true; }
  }
  const window = { dispatchEvent() {} }, context = vm.createContext({ window, JASSUB: Renderer, Event, URL, Blob });
  vm.runInContext(rendererSource, context);
  assert.equal(await window.LilacAss.attach(video, { subUrl: 'subtitle.ass' }), true);
  assert.equal(created[0].bounds.width, 2100); assert.equal(created[0].bounds.height, 900); assert.equal(created[0].bounds.x, 0);
  video.style.objectFit = 'contain'; window.LilacAss.resize(); await new Promise(resolve => setImmediate(resolve));
  assert.equal(created[0].bounds.width, 1600); assert.equal(created[0].bounds.x, 250);
  await window.LilacAss.destroy(); assert.equal(window.LilacAss.active, false);
});

test('a slower earlier subtitle search does not replace the source or maker picked after it', async () => {
  const elements = {}, $ = selector => (elements[selector] ||= { value: selector === '#skipTitle' ? '체인소맨' : selector === '#skipEpisode' ? '6' : '', textContent: '' });
  const pending = [], attached = [];
  const context = vm.createContext({ $, localStorage: { setItem() {} }, playbackRequestId: 1, currentPlaybackContext: {}, currentSubtitle: null,
    KOREAN_SOURCES: ['kairan', 'csora', 'anissia'], SUBTITLE_SOURCE_LABELS: { kairan: 'Kairan', csora: 'Csora', anissia: 'Anissia' },
    window: { lilac: { savedSubtitles: async () => [], findSubtitle: (source, _title, _episode, _anime, options = {}) => new Promise((resolve, reject) => pending.push({ source, maker: options.maker, resolve, reject })) } },
    subtitleStoreKey: () => 'key', subtitleSearchAnime: () => ({}), pressSubtitleSource() {}, renderSubtitleSheet() {}, preferAiSubtitle() {}, syncSettingChoices() {}, settingsSubtitleSource: () => 'reanime', syncPlayerSettingsUI() {}, renderAnissiaMakers() {},
    communityLabel: (source, result) => `${source}${result.maker ? ` · ${result.maker}` : ''}`, attachSubtitle: (url, label) => attached.push(label) });
  vm.runInContext(section('// Each chip press', '// Quality:'), context);
  vm.runInContext(section('async function selectAnissiaMaker', '// Writes one subtitle setting'), context);
  const settle = async () => { for (let i = 0; i < 5; i++) await new Promise(resolve => setImmediate(resolve)); };
  const kairan = context.switchSubtitleSource('kairan'); await settle();
  const csora = context.switchSubtitleSource('csora'); await settle();
  pending[1].resolve({ url: 'csora', path: 'csora' }); pending[0].resolve({ url: 'kairan', path: 'kairan' }); await Promise.all([kairan, csora]);
  assert.deepEqual(attached, ['csora']);
  const first = context.selectAnissiaMaker('A'), second = context.selectAnissiaMaker('B');
  pending[3].resolve({ url: 'b', path: 'b', maker: 'B' }); pending[2].reject(new Error('none')); await Promise.all([first, second]);
  assert.deepEqual(attached, ['csora', 'anissia · B']);
  assert.equal($('#subtitleState').textContent, 'Anissia · B 자막을 찾는 중...');
});

test('the Re:Anime chip puts on the site track without a Korean one instead of a machine translation', async () => {
  const elements = {}, $ = selector => (elements[selector] ||= { value: '', textContent: '' });
  const english = { label: 'English (Full Subtitles)', url: 'en' }, signs = { label: 'English (Signs & Songs)', url: 'ss' }, picked = [], aiPrefs = [];
  let translations = 0, savedApplied = 0;
  const context = vm.createContext({ $, localStorage: { setItem() {} }, playbackRequestId: 1, currentPlaybackContext: { subtitleTracks: [signs, english] }, currentSubtitle: null,
    KOREAN_SOURCES: ['kairan', 'csora', 'anissia'], SUBTITLE_SOURCE_LABELS: {},
    window: { lilac: { savedSubtitles: async () => [{ source: 'gemini', path: 'ai.vtt' }] } },
    subtitleStoreKey: () => 'key', pressSubtitleSource() {}, renderSubtitleSheet() {}, preferAiSubtitle: on => aiPrefs.push(on), syncSettingChoices() {}, settingsSubtitleSource: () => 'reanime', syncPlayerSettingsUI() {},
    isKoreanTrack: track => /korean/i.test(track.label), translationSourceTrack: () => english, selectSubtitleTrack: track => picked.push(track.url),
    applySavedSubtitle: () => savedApplied++, autoTranslate: async () => { translations++; return true; }, trackSourceLabel: () => 'Re:Anime' });
  vm.runInContext(section('// Each chip press', '// Quality:'), context);
  await context.switchSubtitleSource('reanime');
  assert.deepEqual(picked, ['en']); assert.equal(translations, 0); assert.equal(savedApplied, 0); assert.deepEqual(aiPrefs, [false]);
  assert.equal(context.currentPlaybackContext.sheetSource, 'reanime');
});

test('auto skip preserves the remaining delay across repeated pauses', () => {
  let now = 0;
  const video = { currentTime: 10, paused: false }, pill = { classList: classList() };
  const context = vm.createContext({
    autoSkipState: {}, activeSkip: { startTime: 10, endTime: 90 }, activeSkipKey: 'op',
    $: selector => selector === '#video' ? video : pill,
    playerFlag: () => true, Date: { now: () => now }
  });
  vm.runInContext(section('// Explicit seeks', 'function setPlayerLocked'), context);
  context.resetAutoSkipState(); context.updateSkipState(video);
  now = 1000; video.paused = true; context.pauseAutoSkipClock();
  now = 11000; context.updateSkipState(video);
  assert.equal(video.currentTime, 10, 'a long pause does not skip');
  context.pauseAutoSkipClock(); // Repeated notifications must not restart the pause.
  video.paused = false; context.resumeAutoSkipClock(); context.updateSkipState(video);
  assert.equal(video.currentTime, 10, 'resuming does not skip immediately');
  now = 11500; video.paused = true; context.pauseAutoSkipClock();
  now = 21500; video.paused = false; context.resumeAutoSkipClock();
  now = 22499; context.updateSkipState(video);
  assert.equal(video.currentTime, 10, 'the remaining second must elapse');
  now = 22500; context.updateSkipState(video);
  assert.equal(video.currentTime, 90, 'skips after 2.5 seconds excluding both pauses');

  video.currentTime = 10; video.paused = true; context.resetAutoSkipState(); context.updateSkipState(video);
  now = 32500; context.updateSkipState(video);
  assert.equal(video.currentTime, 10, 'entering a segment while paused does not skip');
  video.paused = false; context.resumeAutoSkipClock();
  now = 34999; context.updateSkipState(video); assert.equal(video.currentTime, 10);
  now = 35000; context.updateSkipState(video); assert.equal(video.currentTime, 90);
});

test('manual seeks suppress only the destination skip segment and reset for a new video', () => {
  let now = 0;
  const video = { currentTime: 0 }, pill = { classList: classList() };
  const context = vm.createContext({
    autoSkipState: { enteredKey: null, enteredAt: 0, skippedKey: null, manualSeekTime: null },
    activeSkip: null, activeSkipKey: null,
    $: selector => selector === '#video' ? video : pill,
    playerFlag: () => true, Date: { now: () => now }
  });
  vm.runInContext(section('// Explicit seeks', 'function setPlayerLocked'), context);
  const op = { startTime: 10, endTime: 90 }, ed = { startTime: 200, endTime: 260 };
  const update = (segment, time) => {
    video.currentTime = time; context.activeSkip = segment;
    context.activeSkipKey = segment === op ? 'op' : segment === ed ? 'ed' : null;
    context.updateSkipState(video);
  };
  update(op, 10); now += 3000; update(op, 13);
  assert.equal(video.currentTime, 90, 'normal playback skips');
  context.seekPlayer(20); update(op, 20); now += 3000; update(op, 23);
  assert.equal(video.currentTime, 23, 'seeking back into an already skipped OP allows watching');
  assert.equal(pill.classList.contains('hidden'), false, 'manual skip remains available');
  context.seekPlayer(30); now += 3000; update(op, 33);
  assert.equal(video.currentTime, 33, 'seeking within the segment keeps the exemption');
  update(null, 100); update(ed, 200); now += 3000; update(ed, 203);
  assert.equal(video.currentTime, 260, 'later segment still skips');
  context.seekPlayer(5); update(null, 5); update(op, 10); now += 3000; update(op, 13);
  assert.equal(video.currentTime, 90, 'seeking before the segment allows normal auto skip');
  context.seekPlayer(20); context.resetAutoSkipState(); update(op, 20); now += 3000; update(op, 23);
  assert.equal(video.currentTime, 90, 'new playback clears the exemption');
});

test('V key seeks forward by vSeekSeconds (default 30s) and ignores typing inputs', () => {
  const h = setup(), seeks = [], hints = [];
  h.video.currentTime = 100; h.video.duration = 200;
  h.context.seekPlayer = target => { seeks.push(target); h.video.currentTime = target; };
  h.context.showSeekHint = (seconds, target) => hints.push({ seconds, target });
  const vKey = (overrides = {}) => ({ key: 'v', code: 'KeyV', preventDefault() { this.prevented = true; }, ...overrides });

  // Default 30 seconds, including Korean IME ('ㅍ' on KeyV)
  const first = vKey({ key: 'ㅍ' });
  h.context.handlePlayerKey(first);
  assert.equal(first.prevented, true);
  assert.deepEqual(seeks, [130]);
  assert.deepEqual(hints, [{ seconds: 30, target: 130 }]);

  // Custom vSeekSeconds clamped to video duration
  h.storage.set('vSeekSeconds', '90');
  h.context.handlePlayerKey(vKey());
  assert.deepEqual(seeks, [130, 200]);
  assert.deepEqual(hints.at(-1), { seconds: 90, target: 200 });

  // Ignored when focused in text/search/number inputs, textarea, select, or contentEditable
  for (const active of [
    { tagName: 'INPUT', type: 'text' },
    { tagName: 'INPUT', type: 'search' },
    { tagName: 'INPUT', type: 'number' },
    { tagName: 'TEXTAREA' },
    { tagName: 'SELECT' },
    { tagName: 'DIV', isContentEditable: true }
  ]) {
    h.document.activeElement = active;
    const ev = vKey();
    h.context.handlePlayerKey(ev);
    assert.equal(ev.prevented, undefined);
  }
  assert.equal(seeks.length, 2);

  // Ignored with modifier keys
  h.document.activeElement = { tagName: 'BODY', matches: () => false };
  const mod = vKey({ ctrlKey: true });
  h.context.handlePlayerKey(mod);
  assert.equal(mod.prevented, undefined);
  assert.equal(seeks.length, 2);
});

test('V-key seek controls exist in settings and sync localStorage', () => {
  const $html = require('cheerio').load(fs.readFileSync(path.join(__dirname, '../src/index.html'), 'utf8'));
  assert.equal($html('#vSeekSeconds').attr('type'), 'number');
  assert.equal($html('#psVSeekSeconds').attr('type'), 'number');
  assert.ok($html('#psVSeekSteps button').length >= 3);

  const h = setup(), original$ = h.context.$;
  const label = { textContent: '' }, psInput = { value: '' }, mainInput = { value: '' };
  const stepButtons = $html('#psVSeekSteps button').map((_, node) => ({
    dataset: { vSeek: $html(node).attr('data-v-seek') },
    classList: classList()
  })).get();
  const map = { '#psVSeekLabel': label, '#psVSeekSeconds': psInput, '#vSeekSeconds': mainInput };
  h.context.$ = selector => map[selector] || original$(selector);
  h.context.$$ = selector => selector === '#psVSeekSteps button' ? stepButtons : [];
  h.context.syncPlayerSettingsUI = () => {
    const s = h.context.vSeekSeconds();
    label.textContent = `${s}초`;
    psInput.value = String(s);
    stepButtons.forEach(b => b.classList.toggle('selected', Number(b.dataset.vSeek) === s));
  };
  vm.runInContext(section('function setVSeekSeconds(', "if ($('#psVSeekSeconds'))") + "\nif ($('#psVSeekSeconds')) $('#psVSeekSeconds').onchange = event => setVSeekSeconds(event.target.value);", h.context);

  stepButtons.find(b => b.dataset.vSeek === '60').onclick();
  assert.equal(h.storage.get('vSeekSeconds'), '60');
  assert.equal(mainInput.value, '60');
  assert.equal(psInput.value, '60');
  assert.equal(label.textContent, '60초');
  assert.equal(stepButtons.find(b => b.dataset.vSeek === '60').classList.contains('selected'), true);

  psInput.onchange({ target: { value: '9999' } });
  assert.equal(h.storage.get('vSeekSeconds'), '600');
});

test('showSyncDone auto-dismisses after 2 seconds without waiting for confirm button', () => {
  const h = setup();
  const appSource = fs.readFileSync(path.join(__dirname, '../src/app.js'), 'utf8');
  const first = appSource.indexOf('function showSyncDone(');
  const end = appSource.indexOf('// The site\'s own dialogue track', first);
  const box = { classList: classList('hidden') };
  const textEl = { textContent: '' };
  const applyBtn = { textContent: '', onclick: null, classList: classList() };
  const dismissBtn = { textContent: '', onclick: null, classList: classList() };
  const map = { '#subtitleOffer': box, '#subtitleOfferText': textEl, '#subtitleOfferApply': applyBtn, '#subtitleOfferDismiss': dismissBtn };
  h.context.$ = selector => map[selector];
  h.context.offerKoreanSubtitle = {};
  h.context.toast = () => {};
  vm.runInContext(appSource.slice(first, end), h.context);

  let undone = 0;
  h.context.showSyncDone('자막 싱크를 자동으로 맞췄어요 (1.20초 앞당김)', () => { undone++; return true; });
  assert.equal(box.classList.contains('hidden'), false);
  assert.equal(dismissBtn.classList.contains('hidden'), true);
  assert.equal(applyBtn.textContent, '되돌리기');

  h.advance(1999);
  assert.equal(box.classList.contains('hidden'), false);
  h.advance(1);
  assert.equal(box.classList.contains('hidden'), true);
  assert.equal(undone, 0);

  // Undo still works while visible
  h.context.showSyncDone('자막 싱크를 자동으로 맞췄어요 (0.50초 늦춤)', () => { undone++; return true; });
  applyBtn.onclick();
  assert.equal(undone, 1);
  assert.equal(box.classList.contains('hidden'), true);
});
