const {test} = require('node:test');
const assert = require('node:assert/strict');
const {createPlayerHeaders} = require('../electron/player-headers.cjs');

test('only the active player receives headers, and CDN requests never inherit credentials', () => {
  const player = createPlayerHeaders();
  const request = (host, changes = {}) => player.apply({
    webContentsId: 1, resourceType: 'xhr', url: 'https://' + host + '/part.ts',
    requestHeaders: {Accept:'*/*'}, ...changes
  }, 1);
  const headers = { Cookie:'private', Authorization:'token', Origin:'https://player.test' };
  player.activate({url:'https://stream.test/a', headers, mediaOrigins:['https://cdn.test']});
  assert.deepEqual(request('stream.test'), {Accept:'*/*', ...headers});
  assert.deepEqual(request('cdn.test'), {Accept:'*/*', Origin:headers.Origin});
  assert.deepEqual(request('other.test'), {Accept:'*/*'});
  assert.deepEqual(request('stream.test', {webContentsId:2}), {Accept:'*/*'});
  assert.deepEqual(request('stream.test', {resourceType:'image'}), {Accept:'*/*'});
  player.activate({url:'https://other.test/file'});
  assert.deepEqual(request('stream.test'), {Accept:'*/*'});
  player.activate(null);
  assert.equal(player.matches({webContentsId:1, resourceType:'media', url:'https://other.test/file'},1), false);
});
