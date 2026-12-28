const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path'), crypto = require('node:crypto');
const Module = require('node:module');

// updater.cjs asks Electron for `shell` only; a stand-in lets it load under plain Node.
// Linux CI runs from a checkout outside /opt. Exercise the portable build there.
const portable = process.platform === 'linux' && process.arch === 'x64';
const originalImage = process.env.APPIMAGE;
if (portable) process.env.APPIMAGE = '/tmp/LilacAnime.AppImage';
const load = Module._load;
Module._load = function (request, ...rest) { return request === 'electron' ? { shell: { openPath: async () => '' } } : load.call(this, request, ...rest); };
const { Updater, assetDigest, fileSha256 } = require('../electron/updater.cjs');
Module._load = load;
if (originalImage === undefined) delete process.env.APPIMAGE;
else process.env.APPIMAGE = originalImage;

function fixture(t, version = '0.5.63') {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'lilac-updater-')); t.after(() => fs.rmSync(temp, { recursive: true, force: true }));
  const app = { getVersion: () => version, getPath: () => temp };
  return { temp, app, dir: path.join(temp, 'LilacAnime-update') };
}

test('installers of this version and older ones are removed at start; a newer one stays (issue #28)', t => {
  const { app, dir } = fixture(t); fs.mkdirSync(dir);
  for (const name of ['LilacAnime-Setup-0.5.50.exe', 'LilacAnime-Setup-0.5.63.exe', 'LilacAnime-Setup-0.5.64.exe', 'LilacAnime-Setup-0.5.64.exe.part', 'notes.txt']) fs.writeFileSync(path.join(dir, name), 'x');
  new Updater({ app, broadcast() {} });
  assert.deepEqual(fs.readdirSync(dir).sort(), ['LilacAnime-Setup-0.5.64.exe', 'notes.txt']);
});

test('a downloaded installer must match the SHA-256 the release gives', async t => {
  const { app, dir } = fixture(t), data = Buffer.from('installer bytes'), sha = crypto.createHash('sha256').update(data).digest('hex');
  assert.equal(assetDigest({ digest: `sha256:${sha.toUpperCase()}` }), sha); assert.equal(assetDigest({ digest: 'md5:abc' }), ''); assert.equal(assetDigest({}), '');
  const file = path.join(app.getPath(), 'file.bin'); fs.writeFileSync(file, data); assert.equal(await fileSha256(file), sha);
  const realFetch = globalThis.fetch; t.after(() => { globalThis.fetch = realFetch; });
  globalThis.fetch = async () => new Response(data, { headers: { 'content-length': String(data.length) } });
  const download = async digest => {
    const updater = new Updater({ app, broadcast() {} });
    updater.asset = { browser_download_url: 'https://example.test/LilacAnime-Setup.exe', size: data.length, ...(digest ? { digest } : {}) }; updater.state.latest = '0.5.64';
    return updater.download();
  };
  const wrong = await download(`sha256:${'0'.repeat(64)}`);
  assert.equal(wrong.status, 'error'); assert.match(wrong.error, /SHA-256/); assert.deepEqual(fs.readdirSync(dir), []);
  assert.equal((await download(`sha256:${sha}`)).status, 'ready');
  // In-place AppImage replacement requires a digest, even for older releases.
  assert.equal((await download('')).status, portable ? 'error' : 'ready');
});

test('자동 업데이트 off: no scheduled check, no download on a manual check, nothing installed on quit (issue #28)', async t => {
  const { app } = fixture(t);
  const realFetch = globalThis.fetch; t.after(() => { globalThis.fetch = realFetch; });
  const name = portable ? 'LilacAnime-linux-x86_64.AppImage'
    : process.platform === 'darwin' ? 'LilacAnime-mac-' + process.arch + '.dmg' : 'LilacAnime-Setup.exe';
  let fetched = 0;
  globalThis.fetch = async () => { fetched++; return new Response(JSON.stringify({ tag_name: 'v0.5.64', body: '', assets: [{ name, size: 1, browser_download_url: 'https://example.test/' + name }] })); };
  const updater = new Updater({ app, broadcast() {} });
  assert.equal(updater.state.auto, true, 'on by default');
  updater.setAuto(false);
  assert.equal(new Updater({ app, broadcast() {} }).state.auto, false, 'the choice is kept across starts');
  await updater.check({ scheduled: true });
  assert.equal(fetched, 0); assert.equal(updater.state.status, 'idle');
  let downloads = 0; updater.download = async () => { downloads++; };
  assert.equal((await updater.check()).status, 'available'); assert.equal(downloads, 0);
  let installs = 0; updater.install = () => { installs++; };
  updater.state.status = 'ready'; updater.installOnQuit(); assert.equal(installs, 0);
  updater.setAuto(true); updater.installOnQuit(); assert.equal(installs, process.platform === 'darwin' ? 0 : 1);
});

test('AppImage replacement preserves the old executable on a digest mismatch', async t => {
  const { replaceAppImage } = require('../electron/updater.cjs');
  const { temp } = fixture(t);
  const target = path.join(temp, 'Lilac Anime.AppImage'), next = path.join(temp, 'next');
  fs.writeFileSync(target, 'old', {mode:0o755});
  fs.writeFileSync(next, 'verified');
  assert.throws(() => replaceAppImage(target, next, 'invalid'), /SHA-256/);
  assert.equal(fs.readFileSync(target, 'utf8'), 'old');
  replaceAppImage(target, next, await fileSha256(next));
  assert.equal(fs.readFileSync(target, 'utf8'), 'verified');
  if (process.platform !== 'win32') assert.equal(fs.statSync(target).mode & 0o700, 0o700);
  assert.deepEqual(fs.readdirSync(temp).sort(), ['Lilac Anime.AppImage','next']);
});
