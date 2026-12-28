// Exercise the actual RE:Anime resolver and HLS player in an isolated profile.
const { app } = require('electron');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
app.setPath('userData', fs.mkdtempSync(path.join(os.tmpdir(), 'lilac-reanime-')));
process.env.LILAC_SMOKE_REANIME = '1';
require('../electron/main.cjs');
