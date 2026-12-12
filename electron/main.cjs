const { app, BrowserWindow, ipcMain, dialog, shell, session, net, Tray, Menu, screen, nativeImage, safeStorage } = require('electron');
const path = require('path');
const zlib = require('zlib');
const cheerio = require('cheerio');
const fs = require('fs');
const { Readable } = require('stream');
const { pipeline } = require('stream/promises');
const AdmZip = require('adm-zip');
const { spawn } = require('child_process');
const { pathToFileURL } = require('url');
const { createFlixProxyUrl, createFlixAvProxyUrl, closeFlixProxy, primeFlix, flixReadable } = require('./flix-proxy.cjs');
const { createCatalogBrowser } = require('./catalog-browser.cjs');
const { createCrossSiteTracks, titleKey: workTitleKey } = require('./cross-site-tracks.cjs');
const { createKoreanSiteSubtitles } = require('./korean-site-subtitles.cjs');
const { createWeeklySchedule } = require('./weekly-schedule.cjs');
const { createProviderSchedule } = require('./provider-schedule.cjs');
const subtitleSource = require('../src/subtitle-source.js');
const { selectMiruroServer } = require('./miruro-playback.cjs');
const { createMiruroBrowser } = require('./miruro-browser.cjs');
const { createCatalogUpdates } = require('./catalog-updates.cjs');
const { createTmdbClient } = require('./tmdb-client.cjs');
const { createAnilistClient } = require('./anilist-client.cjs');
const { DesktopState } = require('./desktop-state.cjs');
const { communityEpisodes, communityFileEpisode, communityLinkEpisodes, planCommunityLinks, pickCommunityFile, selectCommunityFile, COMMUNITY_FONT } = require('./community-matching.cjs');
const { findMatchingLocalSubtitle } = require('./local-subtitle-match.cjs');
let desktopState;
const { compareRelease, releaseDate } = require('../src/anime-metadata.js');
let catalogUpdates;
const { detectOpEd } = require('./oped-fingerprint.cjs');
const { DownloadManager } = require('./download-manager.cjs');
const { Updater } = require('./updater.cjs');
const { SubtitleStore } = require('./subtitle-store.cjs');
const { DeviceSync } = require('./device-sync.cjs');
const { createTranslator } = require('./subtitle-translator.cjs');
const { createSubtitleSync } = require('./subtitle-sync.cjs');
const { createWhisper } = require('./whisper.cjs');
let subtitleTranslator = null;
const translator = () => subtitleTranslator ||= createTranslator(app.getPath('userData'));

// --- 설정 > 연결: this app's traffic alone through WireGuard (see wireguard-proxy.cjs) -----------------------------------
// While it is on, every Chromium session (the window, the hidden player pages, each partition as it is made), Node's
// fetch and the child processes (ffmpeg, uv) go to wireproxy's local HTTP proxy; this computer's and the local network's
// addresses go direct. It is set before anything is asked, so nothing goes out directly while the tunnel comes up.
const { createWireGuardProxy, decodeConfFile } = require('./wireguard-proxy.cjs');
const { createAppRouting } = require('./app-routing.cjs');
// directFetch: Node's fetch outside the tunnel (wireproxy's own download, device sync: a server of the user's).
const appRouting = createAppRouting({ app }), { directFetch } = appRouting, routeSession = appRouting.routeSession;
const wireguard = createWireGuardProxy({ app, safeStorage, spawn, fetch: directFetch });
appRouting.route(wireguard.proxyUrl());
wireguard.onChange(() => appRouting.route(wireguard.proxyUrl()));

app.commandLine.appendSwitch('disable-blink-features','AutomationControlled');
// Android BackgroundAudioService: playback continues while the window is hidden or minimized.
app.commandLine.appendSwitch('disable-background-media-suspend');
app.commandLine.appendSwitch('disable-renderer-backgrounding');
app.setAppUserModelId('com.lilac.anime.desktop');
let mainWindow = null;
let startupComplete = false;
const singleInstanceLock = app.requestSingleInstanceLock();
if (!singleInstanceLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    const win = mainWindow && !mainWindow.isDestroyed() ? mainWindow : null;
    if (win) { if (win.isMinimized()) win.restore(); win.show(); win.focus(); }
    else if (startupComplete) createWindow();
  });
}

const API = 'https://api.jikan.moe/v4';
const LINKKF_API = 'https://linkkf1.5imgdarr.top/api';
const LINKKF_EPISODE_API = 'https://linkkfep1.5imgdarr.top';
const LINKKF_WEB = 'https://linkkf.app';
const LINKKF_UA = `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${process.versions.chrome||'131.0.0.0'} Safari/537.36`;
// RE:Anime moved from reanime.to to reanime.cz in November 2026 (the old name answers every address, its API's too,
// with a redirect to the new home page). Requests go to REANIME_WEB. The addresses the app keeps for a work and an
// episode (내 목록, 시청 기록, downloads, saved subtitles, the phone's sync: all keyed by them) stay on REANIME_ID, as
// they were saved, so nothing saved before is lost and both devices keep naming an episode the same way; reanimeLive()
// turns one into the site's address of now when it is fetched or opened. A later move changes REANIME_WEB only.
const REANIME_WEB = 'https://reanime.cz';
const REANIME_ID = 'https://reanime.to';
const reanimeLive = url => String(url || '').replace(/^https?:\/\/(?:www\.)?reanime\.(?:to|cz)(?=[/?#]|$)/i, REANIME_WEB);
const ANIMENOSUB_WEB = 'https://animenosub.to';
const MIRURO_WEB = 'https://www.miruro.to';
const ANDROID_WEBVIEW_UA = 'Mozilla/5.0 (Linux; Android 13) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36';
const resolvedStreamHeaders = new Map();
// Headers of the Miruro stream playing in the main window. Its playlists and segments come from several hosts, so they
// go on every video request of the player (see the session hooks) until another episode is resolved.
let playerStreamHeaders = null;
const malIdCache = new Map();
// Every AniList question goes through this client: spaced, held back by the server's limit, shared and kept for ten
// minutes. It throws when AniList did not answer, so a failure is never read (or kept) as "nothing found".
const anilist = createAnilistClient({ userAgent: `LilacAnime-Desktop/${app.getVersion()}` });
let downloadManager;
let updater;
let subtitleSync=null,whisper=null;

async function coverDataUrl(rawUrl){
  return String(rawUrl||'');
}

async function resolveMalIdFromAniList(anilistId){
  const id=Number(anilistId);if(!id)return null;if(malIdCache.has(id))return malIdCache.get(id);
  const data=await anilist('query ($id: Int) { Media(id: $id, type: ANIME) { idMal } }',{id}).catch(()=>null);
  const malId=Number(data?.Media?.idMal)||null;if(malId)malIdCache.set(id,malId);return malId;
}

const ANISKIP_TYPES=['op','ed','mixed-op','mixed-ed','recap'];
async function androidOnlineSkipTimes({episode,anilistId,malId,duration}){
  const resolvedMalId=Number(malId)||await resolveMalIdFromAniList(anilistId);if(!resolvedMalId||Number(episode)<=0)return [];
  const allowed=new Set(ANISKIP_TYPES);
  // AniSkip expects repeated types[] parameters. Prefer a duration-matched record and
  // fall back to episodeLength=0, which returns every known match (Android v0.3.9).
  const request=async length=>{
    const query=ANISKIP_TYPES.map(type=>`types[]=${type}`).join('&');
    const url=`https://api.aniskip.com/v2/skip-times/${resolvedMalId}/${Number(episode)}?${query}&episodeLength=${Math.max(0,Math.round(Number(length)||0))}`;
    try{
      const response=await fetch(url,{signal:AbortSignal.timeout(25000),headers:{Accept:'application/json','User-Agent':'LilacAnime Android'}});if(!response.ok)return [];
      const root=await response.json();return (root.results||[]).map(item=>{const interval=item.interval||item;return {type:item.skipType,startTime:Number(interval.startTime),endTime:Number(interval.endTime)}}).filter(item=>allowed.has(item.type)&&Number.isFinite(item.startTime)&&item.startTime>=0&&item.endTime>item.startTime).sort((a,b)=>a.startTime-b.startTime);
    }catch{return []}
  };
  const length=Number(duration)||0;
  if(length>0){const matched=await request(length);if(matched.length)return matched}
  return request(0);
}

async function api(pathname) {
  // Jikan can stop answering without closing the connection: given up after 15 s instead of waited for without end.
  const response = await fetch(`${API}${pathname}`, {
    signal: AbortSignal.timeout(15000),
    headers: { 'User-Agent': `LilacAnime-Desktop/${app.getVersion()}` }
  });
  if (!response.ok) throw new Error(`API 요청 실패 (${response.status})`);
  return response.json();
}

// Same as Android LinkkfApiClient: call timeout 30 s, 3 attempts, 350/700 ms apart.
async function linkkfFetch(url, timeout = 30000) {
  let lastError;
  for (let attempt = 0; attempt < 3; attempt++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeout);
    try {
      const response = await fetch(url, {
        signal: controller.signal,
        headers: { 'User-Agent': LINKKF_UA, Accept: 'application/json,text/plain,*/*', Referer: `${LINKKF_WEB}/` }
      });
      if (!response.ok) throw new Error(`Linkkf HTTP ${response.status}`);
      return await response.json();
    } catch (error) {
      lastError = error;
      if (attempt < 2) await new Promise(resolve => setTimeout(resolve, 350 * (attempt + 1)));
    } finally { clearTimeout(timer); }
  }
  throw new Error(lastError?.name === 'AbortError' ? 'Linkkf 서버 응답 시간이 초과되었습니다.' : `Linkkf 연결 실패: ${lastError?.message || '알 수 없는 오류'}`);
}

function linkkfImage(url = '') {
  if (!url || url.startsWith('https://rez1.ims1.top/')) return url;
  if (url.startsWith('//')) url = `https:${url}`;
  return /^https?:\/\//.test(url) ? `https://rez1.ims1.top/350x/${url}` : url;
}

function linkkfAnime(item = {}) {
  const first = (...keys) => keys.map(key => String(item[key] || '').trim()).find(Boolean) || '';
  const split = value => value.split(/[,|/]/).map(x => x.trim()).filter(Boolean);
  const id = first('postid');
  return {
    provider: 'linkkf', id, mal_id: `linkkf:${id}`,
    title: first('postname', 'name'), title_english: first('english'), title_japanese: first('native'),
    images: { webp: { large_image_url: linkkfImage(first('postthum', 'thumb')) } },
    score: null, year: first('postyear'), type: first('postseasontype') || 'Anime', episodes: null,
    synopsis: first('postcontent', 'description', 'synopsis'), genres: split(first('postanigenres', 'genres')).map(name => ({ name })),
    studios: split(first('poststudios')).map(name => ({ name })), url: `${LINKKF_WEB}/up/${id}/`,
    anilistId: Number(first('anilistid', 'anilist_id', 'postanilistid', 'postanilist', 'anilistId', 'anilist')) || null,
    seriesTagIds: split(first('postanisstagid')).map(Number).filter(Boolean), aired: first('postdate', 'datepub'),
    source: first('anisource'), romaji: first('romaji'), synonyms: first('anisynonyms'), note: first('postnote', 'postnoti')
  };
}

const LINKKF_SCHEDULE_TAGS = [21189, 21190, 21191, 21192, 21193, 21194, 21195]; // 월~일
const LINKKF_SEASON_TYPES = { pv: 5086, movie: 5061, adult16: 5085 };
async function linkkfFilterTags() {
  const load = taxonomy => linkkfFetch(`${LINKKF_API}/link/api.php?taxonomy=${encodeURIComponent(taxonomy)}&limit=200&orderby=name&order=ASC`).then(root => (root.terms || []).map(term => ({ id: Number(term.tag_ID) || 0, name: String(term.name || '').trim(), count: Number(term.count) || 0 })).filter(tag => tag.id > 0 && tag.name));
  const [formats, genres, years] = await Promise.all([load('anime-seasontype'), load('anigenres'), load('anime-seasonys')]);
  return { formats, genres, years: years.reverse() };
}
async function linkkfFilter({ page = 1, limit = 20, seasonTypeIds = [], genreIds = [], yearIds = [] } = {}) {
  const params = new URLSearchParams({ page: String(Number(page) || 1), limit: String(Number(limit) || 20) });
  const ids = list => (Array.isArray(list) ? list : []).map(Number).filter(Boolean).join(',');
  if (ids(seasonTypeIds)) params.set('postseasontypetagid', ids(seasonTypeIds));
  if (ids(genreIds)) params.set('postanigenrestagid', ids(genreIds));
  if (ids(yearIds)) params.set('postyeartagid', ids(yearIds));
  const root = await linkkfFetch(`${LINKKF_API}/singlefilter.php?${params}`);
  const pagination = root.pagination || {};
  return { data: (root.data || []).map(linkkfAnime).filter(a => a.id), page: Number(pagination.current_page) || Number(page) || 1, totalPages: Number(pagination.total_pages) || 1, total: Number(pagination.total_results) || 0 };
}
// Android searches the whole Linkkf catalog locally (title/genre). The full list is the Linkkf catalog index
// (see CATALOGS), loaded in the background like the other sources; it is downloaded here when not loaded yet.
let activeCatalogSource = null;
async function downloadLinkkfCatalog() {
  const found = new Map(), limit = 100;
  for (let page = 1; page <= 400; page += 4) {
    const batch = await Promise.all([0, 1, 2, 3].map(offset => linkkfFetch(`${LINKKF_API}/filter.php?page=${page + offset}&limit=${limit}`).then(root => (root.data || []).map(linkkfAnime)).catch(() => null)));
    if (batch.every(items => items === null)) throw new Error('Linkkf 목록을 불러오지 못했습니다.');
    batch.flat().filter(Boolean).forEach(item => { if (item.id) found.set(item.id, item); });
    if (batch.some(items => !items || items.length < limit)) break;
  }
  return [...found.values()];
}
async function linkkfCatalog() {
  const index = catalogIndex('linkkf');
  if (!index.items.length) { index.items = await downloadLinkkfCatalog(); index.updated = Date.now(); saveCatalogIndex('linkkf'); }
  return index.items;
}
function linkkfSearchKey(value = '') { return String(value).toLowerCase().normalize('NFKC').replace(/[\s\-_:·.,!?'"()[\]~]+/g, ''); }

// Chromium's net.fetch first: with DoH on (configureHostResolver at ready) it reads the sites' HTTPS records and sends
// the name encrypted (ECH), which ISPs that cut connections by the plain name (SNI) in Korea let through. Node's fetch
// has no ECH: it is the fallback when Chromium's request fails outright.
async function providerFetch(url, { json = false, referer } = {}) {
  url = reanimeLive(url); if (referer) referer = reanimeLive(referer);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 45000); // Android ReAnimeClient call timeout
  try {
    const options = { signal: controller.signal, headers: {
      'User-Agent': LINKKF_UA, Accept: json ? 'application/json' : 'text/html,application/xhtml+xml',
      'Accept-Language': 'en-US,en;q=0.9,ko;q=0.7', Referer: referer || new URL(url).origin + '/'
    }};
    const response = await Promise.resolve().then(() => net.fetch(url, options)).catch(error => { if (controller.signal.aborted) throw error; return fetch(url, options); });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    // Awaited here, so the time limit also covers the body (a server that stalls mid-answer held the request for good).
    return await (json ? response.json() : response.text());
  } catch (error) {
    if (error.name === 'AbortError') throw new Error('서버 응답 시간이 초과되었습니다.');
    throw error;
  } finally { clearTimeout(timer); }
}

function reanimeItems(root) {
  const preferred = ['data','results','anime','animes','items','latest_aired','top_weekly'];
  let list = Array.isArray(root) ? root : preferred.map(k => root?.[k]).find(Array.isArray);
  if (!list && root) for (const key of preferred) {
    const nested = root[key]; list = preferred.map(k => nested?.[k]).find(Array.isArray); if (list) break;
  }
  return (list || []).map(raw => {
    const a = raw.anime || raw;
    const title = a.title?.english || a.title?.romaji || a.title?.native || a.title || a.name || raw.title || raw.name || '';
    const link = a.detailUrl || a.detail_url || a.url || a.link || raw.url || raw.link || '';
    const rawSlug = a.anime_id || raw.anime_id || a.slug || a.anime_slug || raw.slug || '';
    const slug = String(link).match(/\/(?:anime|watch)\/([^/?#]+)/)?.[1] || String(rawSlug).replace(/^\/+|\/+$/g,'') || String(title).toLowerCase().replace(/[^a-z0-9]+/g,'-').replace(/^-|-$/g,'');
    const image = a.cover_image || a.cover || a.poster || a.image || raw.cover_image || raw.poster || raw.image || '';
    const imageUrl = typeof image === 'string' ? image : image.extra_large || image.large || image.medium || image.url || image.src || '';
    const genresRaw = a.genres || raw.genres || [];
    const genres = (Array.isArray(genresRaw) ? genresRaw : Object.values(genresRaw)).map(x => ({name: typeof x === 'string' ? x : x.name || x.title || ''})).filter(x=>x.name);
    const episodeCount=Number(a.episodes||0)||Math.max(Number(a.subbed||0),Number(a.dubbed||0))||0;
    const metadata={season:a.season||'',aired:a.start_date||a.started_on||'',totalEpisodes:Number(a.episodes)||null,availableEpisodes:Math.max(Number(a.subbed)||0,Number(a.dubbed)||0),updatedAt:a.episode?.aired||''};
    return {...metadata,provider:'reanime',id:slug,mal_id:`reanime:${slug}`,title,title_english:'',images:{webp:{large_image_url:imageUrl}},score:Number(a.average_score||a.score||0)/10||null,year:a.season_year||a.year||'',type:a.format||'Anime',episodes:episodeCount||null,status:a.status||'',synopsis:a.description||a.synopsis||'',genres,studios:[],url:`${REANIME_ID}/anime/${slug}`,anilistId:Number(a.anilist_id||a.anilistId||a.anilist||0)||null,malId:Number(a.mal_id||0)||null,canWatch:a.can_watch!==false,subbed:Number(a.subbed||0),dubbed:Number(a.dubbed||0)};
  }).filter(x => x.title && x.id);
}

function absoluteUrl(value, base) { try { return new URL(value, base).href; } catch { return ''; } }
// Search pages also carry the sidebar's popular / newest lists, which are not results: onlyResults skips them.
function animenosubList(html, base = `${ANIMENOSUB_WEB}/`, { onlyResults = false } = {}) {
  const $ = cheerio.load(html); const found = new Map(), backdrops = new Set();
  $('a[href]').each((_, node) => {
    if (onlyResults && $(node).closest('#sidebar, header, footer, nav').length) return;
    const el=$(node), href=absoluteUrl(el.attr('href'),base);
    if(!href.startsWith(`${ANIMENOSUB_WEB}/`)||(!href.includes('/anime/')&&!/-episode-\d+/i.test(href)))return;
    const episodeSlug=new URL(href).pathname.split('/').filter(Boolean).pop()||'';
    // An episode link names its series before "-episode-N"; a suffix other than "-dub" belongs to the series too
    // ("…-episode-1-uncensored" is episode 1 of "…-uncensored").
    const seriesSlug=(href.includes('/anime/')?episodeSlug:episodeSlug.replace(/-episode-\d+[a-z]?((?:-[a-z]+)*)$/i,(_,suffix)=>suffix.replace(/-dub(?=-|$)/i,''))).toLowerCase();
    if(!seriesSlug||new URL(href).pathname==='/anime/')return; const container=el.closest('article,li,.item,.film-poster,.post,.ani,div');
    const img=el.find('img').first().length?el.find('img').first():container.find('img').first();
    // The home page's slider has no <img>: its picture is the slide's backdrop (a CSS background). A link with no
    // picture at all has none (an empty address is not the page's own), and a picture from an <img> elsewhere on the
    // page takes the place of a backdrop.
    const src=img.attr('data-src')||img.attr('data-lazy-src')||img.attr('src')||'';
    const backdrop=src?'':(el.closest('.swiper-slide,article,li,.item').find('[style*="background-image"]').first().attr('style')||'').match(/background-image:\s*url\(\s*['"]?([^'")]+)['"]?\s*\)/i)?.[1]||'';
    const poster=src||backdrop?absoluteUrl(src||backdrop,base):'';
    let title=(img.attr('alt')||container.find('h1,h2,h3,h4,.title,.film-name,.post-title').first().text()||el.text()).trim();
    title=title.replace(/\s+episode\s+\d+.*$/i,'').trim()||seriesSlug.replace(/[-_]+/g,' ');
    const id=`animenosub:${seriesSlug}`, current=found.get(id);
    const episodeNumbers=container.find('.ans-num, .epx').map((_,node)=>Number($(node).text().match(/\d+/)?.[0])||0).get();
    const uploaded=Math.max(0,...episodeNumbers,Number(episodeSlug.match(/-episode-(\d+)/i)?.[1])||0);
    const better=!current||(poster&&(!current.images.webp.large_image_url||(backdrops.has(id)&&src)));
    if(better){if(src||!poster)backdrops.delete(id);else backdrops.add(id)}
    if(better)found.set(id,{provider:'animenosub',id:seriesSlug,mal_id:id,title,title_english:'',images:{webp:{large_image_url:poster}},score:null,year:'',type:container.find('.typez').first().text().trim()||'Anime',availableEpisodes:uploaded||null,totalEpisodes:null,episodes:null,synopsis:'',genres:[],studios:[],url:`${ANIMENOSUB_WEB}/anime/${seriesSlug}/`});
  });
  return [...found.values()];
}

function animenosubDetail(html, original) {
  const $=cheerio.load(html), title=($('h1,.film-name,.film-title,.anime-title,.post-title,.entry-title').first().text()||original.title).trim();
  const synopsis=($('.description,.desc,.synopsis,.film-description,.summary').first().text()||$('meta[name=description]').attr('content')||'').trim();
  const poster=absoluteUrl($('div.thumb img').attr('src')||$('div.bigcover img').attr('src')||imageOfMain(original),original.url);
  const genres=[];$('a[href*="/genre/"]').each((_,x)=>{const name=$(x).text().trim();if(name&&!genres.some(g=>g.name===name))genres.push({name})});
  // The other names line ("Siedmiu Rycerzy…, The Seven Knights…, Marronnier Oukoku…, マロニエ王国の七人の騎士") holds the
  // Japanese title, and the info box the season ("Fall 2026") or release date: the AniList entry is found by both, as
  // 애니24's is (see crossSiteTracks).
  const native=animenosubNative($('.alter').first().text());
  const info=name=>$('.spe span').filter((_,span)=>$(span).find('b').first().text().replace(/[:\s]/g,'').toLowerCase()===name).first().text();
  const year=(info('season').match(/(?:19|20)\d{2}/)||info('released').match(/(?:19|20)\d{2}/)||[])[0]||original.year||'';
  return {...original,title,synopsis,genres,images:{webp:{large_image_url:poster}},...(native?{title_japanese:native}:{}),year};
}
// The Japanese name among an "other names" line's (the last one written in kana or kanji, never one in Hangul).
function animenosubNative(text=''){
  return String(text).split(/\s*,\s*/).map(name=>name.trim()).filter(name=>/[぀-ヿ㐀-鿿]/.test(name)&&!/[가-힣]/.test(name)).pop()||'';
}
function imageOfMain(a){return a?.images?.webp?.large_image_url||''}

function providerEpisodes(html, provider, anime) {
  const $=cheerio.load(html), episodes=[];
  $('a[href]').each((_,node)=>{const el=$(node),href=absoluteUrl(el.attr('href'),anime.url);let match;
    const parsed=(()=>{try{return new URL(href)}catch{return null}})();
    // "-episode-3", "-episode-3b", "-episode-3-dub" and suffixed versions ("-episode-1-uncensored").
    if(provider==='animenosub')match=parsed?.pathname.match(/-episode-(\d+)([a-z]?)((?:-[a-z]+)*)\/?$/i);
    else if(provider==='reanime'&&parsed?.pathname.includes('/watch/'))match=(parsed.searchParams.get('ep')||el.text()).match(/(?:episode|ep|#)?\s*(\d+)/i);
    if(!match)return;const number=Number(match[1]);
    // Animenosub's episode list dates each episode ("June 19, 2026"), shown like Re:Anime's air dates.
    const date=provider==='animenosub'?new Date(el.find('.epl-date').text().trim()):null,airedDate=date&&!isNaN(date)?`${date.getFullYear()}-${String(date.getMonth()+1).padStart(2,'0')}-${String(date.getDate()).padStart(2,'0')}`:'';
    episodes.push({name:`${number}${match[2]||''}`,number,url:href,dub:/(?:^|-)dub(?:-|$)/i.test(match[3]||''),provider,anilistId:anime.anilistId||null,...(airedDate?{airedDate}:{})});
  });
  // The same episode is linked more than once (first/last episode buttons); the dated link wins.
  const unique=new Map();for(const x of episodes){const key=`${x.name}:${x.dub}`;if(!unique.has(key)||(!unique.get(key).airedDate&&x.airedDate))unique.set(key,x)}
  return [...unique.values()].sort((a,b)=>a.number-b.number);
}

// Re:ANIME detail pages embed an AniList-like media object and the first episode page
// as a JS object literal (SSR payload). The same data is also served as JSON by the site's
// own /api/v1 routes, which the desktop port prefers; the SSR regexes mirror Android v0.3.9.
function decodeJsString(value=''){if(!value)return '';try{return JSON.parse(`"${value}"`).trim()}catch{return value.replace(/\\"/g,'"').replace(/\\\\/g,'\\').replace(/\\\//g,'/').trim()}}
function reanimeDate(value){const year=Number(value?.year),month=Number(value?.month),day=Number(value?.day);return year&&month&&day?`${year}-${String(month).padStart(2,'0')}-${String(day).padStart(2,'0')}`:''}
function reanimeRelated(list,selfSlug){
  return (Array.isArray(list)?list:[]).map(item=>{
    const slug=String(item.anime_id||'').trim();if(!slug||slug===selfSlug)return null;
    const english=item.title?.english||'',native=item.title?.native||'',romaji=item.title?.romaji||'',poster=item.cover_image?.extra_large||item.cover_image?.large||'';
    return {provider:'reanime',id:slug,mal_id:`reanime:${slug}`,title:english||romaji||native,title_english:'',title_japanese:native,romaji,images:{webp:{large_image_url:poster}},type:item.format||'',relationType:item.relation_type||'',season:item.season||'',year:item.season_year||'',url:`${REANIME_ID}/anime/${slug}`};
  }).filter(Boolean).filter((item,index,array)=>array.findIndex(x=>x.id===item.id)===index);
}
function reanimeMediaFromJson(root,original){
  const title=root.title||{},description=String(root.description||'').replace(/<br\s*\/?>/gi,'\n').replace(/<[^>]+>/g,'').trim();
  const start=reanimeDate(root.start_date),end=reanimeDate(root.end_date);
  return {...original,
    title:original.title||title.english||title.romaji||title.native,title_japanese:title.native||original.title_japanese||'',romaji:title.romaji||'',english:title.english||'',
    synopsis:description||original.synopsis,images:{webp:{large_image_url:root.cover_image?.extra_large||imageOfMain(original)}},
    genres:(root.genres||[]).length?root.genres.map(name=>({name:String(name)})):original.genres,
    studios:(root.studios||[]).map(x=>({name:String(x.name||'')})).filter(x=>x.name),
    synonyms:(root.synonyms||[]).filter(Boolean).join(', '),type:root.format||original.type,year:root.season_year||start.slice(0,4)||original.year,
    status:root.status||original.status,season:root.season||'',source:root.source||'',aired:start&&end?`${start} ~ ${end}`:start,
    score:Number(root.average_score)?Number(root.average_score)/10:original.score,
    anilistId:Number(root.anilist_id)||original.anilistId||null,malId:Number(root.mal_id)||original.malId||null,
    episodes:Number(root.episodes_total)||original.episodes,totalEpisodes:Number(root.episodes_total)||original.totalEpisodes||null,
    availableEpisodes:Math.max(Number(root.subbed??original.subbed)||0,Number(root.dubbed??original.dubbed)||0),subbed:root.subbed==null?original.subbed:Number(root.subbed),dubbed:root.dubbed==null?original.dubbed:Number(root.dubbed),
    related:reanimeRelated(root.relations,original.id)};
}
function reanimeMediaFromHtml(html,original){
  const animeStart=html.indexOf('anime:{'),episodesStart=animeStart>=0?html.indexOf('},episodes:{',animeStart):-1;
  const media=animeStart>=0&&episodesStart>animeStart?html.slice(animeStart,episodesStart):html;
  const str=pattern=>{const match=media.match(pattern);return match?decodeJsString(match[1]):''};
  const list=(pattern,item)=>{const block=media.match(pattern)?.[1];return block?[...block.matchAll(item)].map(m=>decodeJsString(m[1])).filter(Boolean):[]};
  const date=key=>{const m=media.match(new RegExp(`${key}:\\{day:(\\d+),month:(\\d+),year:(\\d+)`));return m?reanimeDate({day:m[1],month:m[2],year:m[3]}):''};
  const $=cheerio.load(html),start=date('start_date'),end=date('end_date');
  const description=str(/description:"((?:\\.|[^"])*)"/).replace(/<br\s*\/?>/gi,'\n').replace(/<[^>]+>/g,'').trim();
  const genres=list(/genres:\[([^\]]*)\]/,/"((?:\\.|[^"])*)"/g),studios=list(/studios:\[([^\]]*)\]/,/name:"((?:\\.|[^"])*)"/g);
  const relStart=html.indexOf('relations:['),relEnd=relStart>=0?html.indexOf('],requested:',relStart):-1,related=[];
  if(relStart>=0&&relEnd>relStart){
    const pattern=/\{anime_id:"([^"]+)",cover_image:\{[^}]*extra_large:"([^"]+)"[^}]*\},format:"([^"]*)",relation_type:"([^"]*)",season:"([^"]*)",season_year:(\d+),title:\{english:"([^"]*)",native:"([^"]*)",romaji:"([^"]*)"/g;
    for(const m of html.slice(relStart,relEnd).matchAll(pattern))related.push({anime_id:decodeJsString(m[1]),cover_image:{extra_large:decodeJsString(m[2])},format:m[3],relation_type:m[4],season:m[5],season_year:Number(m[6]),title:{english:decodeJsString(m[7]),native:decodeJsString(m[8]),romaji:decodeJsString(m[9])}});
  }
  return {...original,
    title:($('h1').first().text().trim()||original.title),title_japanese:str(/title:\{[^}]*native:"((?:\\.|[^"])*)"/)||original.title_japanese||'',
    romaji:str(/title:\{[^}]*romaji:"((?:\\.|[^"])*)"/),english:str(/title:\{[^}]*english:"((?:\\.|[^"])*)"/),
    synopsis:description||$('meta[name=description]').attr('content')||original.synopsis,
    images:{webp:{large_image_url:$('meta[property="og:image"]').attr('content')||imageOfMain(original)}},
    genres:genres.length?genres.map(name=>({name})):original.genres,studios:studios.map(name=>({name})),
    type:str(/format:"([^"]+)"/)||original.type,status:str(/status:"([^"]+)"/)||original.status,source:str(/source:"([A-Z_]+)"/),season:str(/season:"([^"]+)"/),
    year:media.match(/season_year:(\d+)/)?.[1]||start.slice(0,4)||original.year,aired:start&&end?`${start} ~ ${end}`:start,
    anilistId:Number(media.match(/anilist_id:(\d+)/)?.[1])||original.anilistId||null,malId:Number(media.match(/mal_id:(\d+)/)?.[1])||original.malId||null,
    related:reanimeRelated(related,original.id)};
}
// page(): the series page, fetched only when a JSON route fails (it took a whole request before either went out).
async function reanimeDetail(anime,page){
  try{const root=await providerFetch(`${REANIME_WEB}/api/v1/anime/${encodeURIComponent(anime.id)}`,{json:true,referer:anime.url});if(root&&typeof root==='object'&&root.anime_id)return reanimeMediaFromJson(root,anime)}catch{/* SSR payload fallback below. */}
  return reanimeMediaFromHtml(await page(),anime);
}
function reanimeEpisode(raw,anime){
  const number=Number(raw.episode_number);if(!Number.isFinite(number)||number<=0)return null;
  return {name:String(number),number,url:`${REANIME_ID}/watch/${encodeURIComponent(anime.id)}?ep=${number}`,dub:false,provider:'reanime',anilistId:anime.anilistId||null,malId:anime.malId||null,
    title:String(raw.title||'').trim()||`Episode ${number}`,nativeTitle:String(raw.title_japanese||'').trim(),airedDate:String(raw.aired||''),
    isFiller:raw.is_filler===true,isRecap:raw.is_recap===true,playable:raw.playable!==false,subbed:raw.subbed===true,dubbed:raw.dubbed===true,thumbnail:String(raw.thumbnail||'')};
}
function reanimeSsrEpisodes(html,anime){
  // episodes:{data:[{aired:"…",…,episode_number:1,…},…],limit:100,offset:0,total:…,totalPages:…}
  let start=html.indexOf('episodes:{data:[');if(start<0)start=html.indexOf('episodes: {data:[');if(start<0)return [];
  const dataStart=html.indexOf('[',start),dataEnd=html.indexOf('],limit:',dataStart);if(dataEnd<=dataStart)return [];
  const payload=html.slice(dataStart+1,dataEnd),episodes=[];
  for(const match of payload.matchAll(/\{aired:"((?:\\.|[^"])*)",[^{}]*?\}/g)){
    const body=match[0],field=key=>body.match(new RegExp(`[{,]${key}:("(?:\\\\.|[^"])*"|true|false|\\d+)`))?.[1];
    const text=key=>{const value=field(key);return value?.startsWith('"')?decodeJsString(value.slice(1,-1)):''},flag=key=>field(key)==='true';
    const episode=reanimeEpisode({episode_number:Number(field('episode_number')),title:text('title'),title_japanese:text('title_japanese'),aired:text('aired'),is_filler:flag('is_filler'),is_recap:flag('is_recap'),playable:field('playable')!=='false',subbed:flag('subbed'),dubbed:flag('dubbed'),thumbnail:text('thumbnail')},anime);
    if(episode)episodes.push(episode);
  }
  return episodes;
}
// listed: the episode route's answer when it was asked already (beside the series route, see provider:detail).
async function reanimeEpisodes(anime, page, listed = null) {
  // The site's own episode route returns every page at once (the SSR payload only has 100).
  try{
    const root=await (listed||providerFetch(`${REANIME_WEB}/api/v1/anime/${encodeURIComponent(anime.id)}/episodes?limit=2000`,{json:true,referer:anime.url}));
    const list=(Array.isArray(root?.data)?root.data:[]).map(raw=>reanimeEpisode(raw,anime)).filter(Boolean);
    if(list.length)return [...new Map(list.map(ep=>[ep.number,ep])).values()].sort((a,b)=>a.number-b.number);
  }catch{/* SSR payload fallback below. */}
  const detailHtml=await page().catch(()=>'');
  const ssr=reanimeSsrEpisodes(detailHtml,anime);
  if(ssr.length)return [...new Map(ssr.map(ep=>[ep.number,ep])).values()].sort((a,b)=>a.number-b.number);
  let episodes=providerEpisodes(detailHtml,'reanime',anime);
  if(!episodes.length){const watchUrl=`${REANIME_WEB}/watch/${encodeURIComponent(anime.id)}?ep=1`;try { episodes=providerEpisodes(await providerFetch(watchUrl,{referer:anime.url}),'reanime',anime); } catch { /* API count fallback below. */ }}
  const highestParsed=episodes.reduce((max,episode)=>Math.max(max,Number(episode.number)||0),0);
  const count=Math.min(Math.max(Number(anime.subbed||0),Number(anime.episodes||0),highestParsed),5000);
  if(!count)return episodes;
  const byNumber=new Map(episodes.map(episode=>[Number(episode.number),episode]));
  for(let number=1;number<=count;number++)if(!byNumber.has(number))byNumber.set(number,{name:String(number),number,url:`${REANIME_ID}/watch/${encodeURIComponent(anime.id)}?ep=${number}`,dub:false,provider:'reanime',anilistId:anime.anilistId||null});
  return [...byNumber.values()].sort((a,b)=>a.number-b.number);
}

// episode without a url (another site's episode, see crossSiteTracks): only the AniList route is asked.
async function reanimeServers(episode) {
  const parsed=episode.url?new URL(episode.url):null,slug=parsed?.pathname.split('/').filter(Boolean).pop()||'',number=Number(parsed?.searchParams.get('ep')||episode.number||1);
  // Keep the requested audio before ranking HD servers or deduplicating URLs. Flix can list DUB first,
  // and some episodes use the same URL for both labels. A failed SUB must never fall through to DUB.
  const candidatesFrom=links=>links.map(item=>({name:String(item.serverName||''),url:String(item.dataLink||item.link||''),dub:/^dub(?:bed)?$/i.test(String(item.dataType||''))||/\bdub(?:bed)?\b/i.test(String(item.serverName||''))}))
    .filter(item=>item.dub===Boolean(episode.dub)&&/^https:\/\/flixcloud\.cc\/e\//i.test(item.url));
  // The servers come from /api/flix alone. The old /api/watch route answers every episode with a 404 page, after 1 to
  // 9 seconds (45 on a slow line, the request's limit), and the player waited for it before it used Flix's servers.
  // /api/flix is asked by the work's AniList id. An episode from the phone (기기 동기화) comes without it when this
  // computer never opened the work: it is read from the series route by the episode's slug.
  const anilistId=Number(episode.anilistId)||(slug?await providerFetch(`${REANIME_WEB}/api/v1/anime/${encodeURIComponent(slug)}`,{json:true,referer:`${REANIME_WEB}/`}).then(root=>Number(root?.anilist_id)||null,()=>null):null);
  const servers=anilistId?await providerFetch(`${REANIME_WEB}/api/flix/${anilistId}/${number}`,{json:true,referer:`${REANIME_WEB}/`}).then(root=>Array.isArray(root?.servers)?root.servers:[]):[];
  const candidates=candidatesFrom(servers);
  return [...candidates.filter(item=>/HD-?2/i.test(item.name)),...candidates.filter(item=>/HD-?1/i.test(item.name)),...candidates]
    .filter((item,index,array)=>array.findIndex(x=>x.url===item.url)===index);
}
// Subtitle track list only (no stream resolving): lets downloaded Re:ANIME episodes offer tracks too.
async function reanimeSubtitleTracks(episode) {
  for(const server of await reanimeServers(episode)){
    try{
      const html=await providerFetch(server.url,{referer:`${REANIME_WEB}/`});
      const tracks=parseFlixSubtitleTracks(html);if(tracks.length)return {tracks,referer:server.url};
    }catch{/* Try the next server. */}
  }
  return {tracks:[],referer:''};
}

// The servers in their order of preference, each started `stagger` ms after the one before it unless that one has
// answered (or at once when it fails): a host that does not answer no longer holds the next for its whole time limit.
// The first answer is used and the pages still trying are closed.
function firstAnswering(items,attempt,stagger){
  return new Promise((resolve,reject)=>{
    const controller=new AbortController();let started=0,failed=0,done=false,timer=null,lastError=null;
    const finish=(error,value)=>{if(done)return;done=true;clearTimeout(timer);controller.abort();error?reject(error):resolve(value)};
    const next=()=>{
      clearTimeout(timer);if(done||started>=items.length)return;
      const item=items[started++];
      attempt(item,controller.signal).then(value=>finish(null,value),error=>{lastError=error;if(++failed>=items.length)finish(lastError||new Error('모든 영상 서버 연결에 실패했습니다.'));else if(failed>=started)next()});
      if(started<items.length)timer=setTimeout(next,stagger);
    };
    next();
  });
}
// A Linkkf episode's stream: the NR-HD player link from its API (the episode page when there is none).
// options: resolveStreamPage's (a partition of its own lets another site's lookup run beside the player's).
async function resolveLinkkfStream(episode, options = {}) {
  let playerUrl='';try{const root=await linkkfFetch(`https://emdlinkkf.5imgdarr.top/apilink2.php?data=${encodeURIComponent(episode.token)}`);const links=Array.isArray(root.data)?root.data:[];playerUrl=(links.find(x=>String(x.server).toUpperCase()==='NR-HD')||links[0]||{}).link||'';}catch{}
  if(!playerUrl)playerUrl=`${LINKKF_WEB}/up/${encodeURIComponent(episode.postId)}/watch/?slug=${encodeURIComponent(episode.slug)}`;
  return resolveStreamPage(playerUrl,`${LINKKF_WEB}/`,15000,options);
}
// A Linkkf show's episode servers, each with its numbered episodes.
async function linkkfServers(postId) {
  const root = await linkkfFetch(`${LINKKF_EPISODE_API}/api2.php?epid=${encodeURIComponent(postId)}`);
  return (Array.isArray(root) ? root : []).map(server => ({
    id: server.id, name: server.server_name || `Server ${server.id}`,
    episodes: numberTitledEpisodes((server.server_data || []).map(item => ({
      name: String(item.name || item.slug || ''), slug: String(item.slug || ''),
      // The player's episode number (next episode, subtitles, OP/ED) from the name ("12", "12화", "12-13"); an
      // episode named by its title ("80000대장경") is numbered by its place in the list instead.
      number: episodeLabelNumber(item.name) || episodeLabelNumber(item.slug),
      token: String(item.link || `${postId}v${server.id}_${item.slug || ''}`), postId
    })))
  })).filter(server => server.episodes.length);
}
async function resolveProviderEpisode(episode) {
  if(episode.provider==='miruro')return resolveMiruroEpisode(episode);
  if(episode.provider==='ohli24')return resolveOhliEpisode(episode);
  if(episode.provider==='linkani')return resolveLinkaniEpisode(episode);
  if(episode.provider==='reanime') {
    const ordered=await reanimeServers(episode);
    if(!ordered.length)throw new Error('이 작품은 현재 RE:Anime에서 재생할 수 없습니다. 다른 콘텐츠 소스를 선택해주세요.');
    // A server whose segments this app cannot read (HD-1's CDN at present) is passed over for the next one.
    return firstAnswering(ordered,async(server,signal)=>{
      const stream=await resolveStreamPage(server.url,`${REANIME_WEB}/`,30000,{signal});
      if(!await flixReadable(stream.url).catch(()=>true))throw new Error(`RE:Anime ${server.name||''} 서버의 영상을 읽을 수 없습니다. 다른 서버도 안 되면 다른 콘텐츠 소스로 재생해 주세요.`);
      return stream;
    },6000);
  }
  if(episode.provider==='animenosub'){
    const servers=animenosubServers(await providerFetch(episode.url,{referer:`${ANIMENOSUB_WEB}/`}),episode.url);
    // The server picked in the player first, then the preferred kind (RAW under a Korean subtitle), then SUB. Server
    // names point at different hosts from episode to episode and some hosts never answer, so the servers of one kind
    // are tried at once (each in a session of its own) and the first that answers is used; the others are stopped.
    const tierOf=server=>server.label===episode.server?0:server.kind===episode.prefer?1:server.kind==='sub'?2:server.kind==='raw'?3:4;
    const tiers=[...new Set(servers.map(tierOf))].sort((a,b)=>a-b).map(tier=>servers.filter(server=>tierOf(server)===tier));
    let lastError=null;
    for(const tier of tiers){
      const controller=new AbortController();
      try{
        const {stream,server}=await Promise.any(tier.map(server=>resolveStreamPage(server.url,episode.url,15000,{partition:`lilac-resolve-${resolverSlot=(resolverSlot+1)%8}`,waitSubtitle:false,signal:controller.signal}).then(stream=>({stream,server}))));
        return {...stream,servers:servers.map(({label,kind})=>({label,kind})),server:server.label};
      }catch(error){lastError=error.errors?.[0]||error}
      finally{controller.abort()}
    }
    if(servers.length)throw lastError||new Error('모든 영상 서버 연결에 실패했습니다.');
  }
  return resolveStreamPage(episode.url,episode.referer||new URL(episode.url).origin+'/');
}

// Animenosub's server menu: base64 <iframe> snippets labelled "SUB - Moon", "RAW - Omega"… SUB videos carry burned-in
// English subtitles, RAW ones none. Pages without the menu have a single embedded player.
let resolverSlot=0;
function animenosubServers(html,pageUrl){
  const $=cheerio.load(html),servers=[];
  $('option[value]').each((_,option)=>{
    const value=$(option).attr('value');if(!value)return;
    let src='';try{src=cheerio.load(Buffer.from(value,'base64').toString('utf8'))('iframe').attr('src')||''}catch{/* not a server */}
    const label=$(option).text().trim();
    if(src&&label&&!servers.some(server=>server.label===label))servers.push({label,kind:/^raw\b/i.test(label)?'raw':/^dub\b/i.test(label)?'dub':'sub',url:absoluteUrl(src,pageUrl)});
  });
  const embedded=absoluteUrl($('iframe[src]').first().attr('src')||$('iframe[data-src]').first().attr('data-src')||'',pageUrl);
  if(!servers.length&&embedded)servers.push({label:'기본',kind:'sub',url:embedded});
  return servers;
}

// --- Miruro --------------------------------------------------------------------------------------------------------
// The site's own catalog API (AniList data under Miruro ids). Answers are gzip XORed with "miruro/catalog"; lists take
// 12 or 15 entries a page and are paged with a cursor. Asked from a hidden Miruro page in the background (miruro-browser).
const MIRURO_KEY=Buffer.from('miruro/catalog');
const miruroRequest=createMiruroBrowser({BrowserWindow});
async function miruroApi(pathname,params={}){
  // These mirrors share catalog IDs and media providers. Keep .to primary; retry a
  // compatible mirror only for connection/server failures, never a bad catalog query.
  let lastError;
  for(const origin of [MIRURO_WEB,'https://www.miruro.tv','https://www.miruro.cx','https://www.miruro.bz']){
    const url=new URL(`/api/v1/${pathname}`,origin);
    for(const [key,value] of Object.entries(params))if(value!==undefined&&value!==null&&value!=='')url.searchParams.set(key,String(value));
    try{
      const {response,body:data}=await miruroRequest(url);
      if(!response.ok){const error=new Error(`Miruro HTTP ${response.status}`);error.permanent=response.status>=400&&response.status<500&&![403,408,429].includes(response.status);throw error}
      for(let i=0;i<data.length;i++)data[i]^=MIRURO_KEY[i%MIRURO_KEY.length];
      return JSON.parse(zlib.gunzipSync(data).toString('utf8'));
    }catch(error){if(error.permanent)throw error;lastError=error}
  }
  throw lastError;
}
function miruroText(html=''){return String(html||'').replace(/<br\s*\/?>/gi,'\n').replace(/<[^>]+>/g,'').replace(/&mdash;/g,'—').replace(/&ndash;/g,'–').replace(/&quot;/g,'"').replace(/&#0?39;|&apos;/g,"'").replace(/&lt;/g,'<').replace(/&gt;/g,'>').replace(/&amp;/g,'&').trim()}
function miruroItem(raw={}){
  const title=raw.title||{},native=title.native||'',externalId=key=>Number(raw.external_ids?.[key]?.[0])||null;
  return {provider:'miruro',id:raw.id,mal_id:`miruro:${raw.id}`,title:title.english||title.romaji||native,title_english:'',title_japanese:native,romaji:title.romaji||'',
    images:{webp:{large_image_url:raw.cover_url||''}},score:Number(raw.average_score)?Number(raw.average_score)/10:null,year:raw.season_year||'',type:raw.format||'Anime',
    season:raw.season||'',aired:raw.started_on||'',totalEpisodes:Number(raw.episode_count)||null,availableEpisodes:Object.values(raw.episode_counts||{}).some(value=>value!=null)?Math.max(...Object.values(raw.episode_counts).map(value=>Number(value)||0)):null,episodes:Number(raw.episode_count)||null,status:String(raw.status||'').toLowerCase().replace(/_/g,' ').replace(/^./,c=>c.toUpperCase()),synopsis:miruroText(raw.description),genres:(raw.genres||[]).map(name=>({name:String(name)})),studios:[],
    url:`${MIRURO_WEB}/watch/${raw.id}`,anilistId:externalId('anilist'),malId:externalId('mal')};
}
function miruroEpisode(raw,anime){
  const number=Number(raw.episode_number);if(!Number.isFinite(number)||number<=0)return null;
  return {name:String(number),number,url:`${MIRURO_WEB}/watch/${anime.id}?ep=${number}`,animeId:anime.id,dub:false,provider:'miruro',anilistId:anime.anilistId||null,malId:anime.malId||null,
    title:String(raw.title||'').trim()||`Episode ${number}`,airedDate:String(raw.aired_on||''),isFiller:raw.canon_type==='filler',isRecap:raw.canon_type==='recap',thumbnail:String(raw.thumbnail_url||'')};
}
// The site's own rules: a movie's episode list is kind "film" (as "regular" it is empty), and episodes past the
// available count or not aired yet are listed but cannot be played.
function miruroPlayableEpisodes(list,root,now=Date.now()){
  const counts=root.episode_counts||{},raw=counts.raw??null,limit=[root.episode_count,raw].reduce((min,value)=>value==null?min:min==null?value:Math.min(min,value),null);
  return list.filter(raw=>{
    const number=Number(raw.episode_number);if(limit!=null&&number>limit)return false;
    if(counts.raw!=null||number<=Math.max(counts.sub??0,counts.dub??0))return true;
    const aired=raw.aired_on?Date.parse(raw.aired_on):NaN;return Number.isFinite(aired)?aired<=now:root.status!=='NOT_YET_RELEASED';
  });
}
// A show's episodes: the films of a movie, the regular ones of a series (all of them when it has none of that kind). The
// list is asked for whole and picked here: since October 2026 the API answers a kind in the request with 400
// ("Unsupported catalog request"), which left every Miruro show without episodes (and the home rails empty).
async function miruroEpisodeList(root){
  const list=(await miruroApi(`anime/${root.id}/episodes`,{limit:10000}))?.data||[],kind=root.format==='MOVIE'?'film':'regular',own=list.filter(raw=>raw.kind===kind);
  return own.length?own:list;
}
// Whether a show has an episode to play now (the home rail's check), remembered for half an hour.
const miruroEpisodeCheck=new Map();
async function miruroHasEpisodes(root){
  const known=miruroEpisodeCheck.get(root.id);if(known&&Date.now()-known.time<30*60*1000)return known.value;
  const list=await miruroEpisodeList(root).catch(()=>null);
  const value=Boolean(list&&miruroPlayableEpisodes(list,root).length);
  miruroEpisodeCheck.set(root.id,{value,time:Date.now()});return value;
}
async function miruroDetail(anime){
  const root=await miruroApi(`anime/${anime.id}`);
  const [episodes,relations]=await Promise.all([miruroEpisodeList(root),miruroApi(`anime/${anime.id}/relations`).catch(()=>null)]);
  const start=root.started_on||'',end=root.ended_on||'',studios=root.studios||[];
  const data={...anime,...miruroItem(root),studios:(studios.filter(item=>item.is_animation_studio).length?studios.filter(item=>item.is_animation_studio):studios.slice(0,2)).map(item=>({name:item.name})),
    aired:start&&end?`${start} ~ ${end}`:start,related:(relations?.data||[]).filter(item=>item.anime?.id).map(item=>({...miruroItem(item.anime),relationType:item.kind||''}))};
  return {data,episodes:miruroPlayableEpisodes(episodes,root).map(raw=>miruroEpisode(raw,data)).filter(Boolean),unavailable:false};
}
// The play route lists every track: "sub" has English burned in, "ssub" (SOFT) is the clean video with separate
// subtitle files, "raw" the broadcast without any, "dub" comes last. Servers without a direct HLS stream (embed pages
// only) are left out. Order: the server picked in the player; under a Korean subtitle (prefer "raw") a clean video
// (RAW / SOFT), otherwise SOFT with an English subtitle file (applied, and offered for Gemini translation like Re:Anime's
// tracks), then SUB; within a kind the provider that worked last, then the steadiest ones.
const MIRURO_KINDS={sub:'sub',ssub:'soft',raw:'raw',dub:'dub'},MIRURO_PROVIDERS=['anikoto','kickassanime','icarus','aniwaves'];
let miruroWorkingProvider='';
// Request headers of Miruro subtitle files by address: their hosts want the video server's Referer and Origin.
const miruroTrackHeaders=new Map();
function remoteTrackOptions(url,referer=''){
  const headers=miruroTrackHeaders.get(String(url));
  return headers?{referer:headers.Referer||'',userAgent:LINKKF_UA,headers}:{referer:/^https:\/\//i.test(referer||'')?referer:'https://flixcloud.cc/',userAgent:ANDROID_WEBVIEW_UA};
}
const isEnglishTrack=track=>/^en/i.test(track.language||'')&&!/forced|sign/i.test(track.label||'');
// Another site's episode (see crossSiteTracks): Miruro's show of an AniList entry, found by searching its titles (Miruro
// ids are its own) and taking the hit whose AniList id is the one asked for, and the subtitle files of its SOFT servers
// (the steadiest provider first; one file per language and name).
async function miruroIdByAnilist(anilistId,titles=[]){
  for(const title of [...new Set(titles.filter(Boolean))]){
    const root=await miruroApi('anime',{q:title,limit:15});
    const hit=(root?.data||[]).find(raw=>Number(raw.external_ids?.anilist?.[0])===Number(anilistId));
    if(hit)return hit.id;
  }
  return null;
}
async function miruroSubtitleTracks(animeId,number){
  const root=await miruroApi(`anime/${animeId}/episodes/${number}/play`),tracks=[];
  const known=provider=>{const index=MIRURO_PROVIDERS.indexOf(provider.provider);return index<0?MIRURO_PROVIDERS.length:index};
  for(const track of (root.tracks||[]).filter(item=>MIRURO_KINDS[item.track]==='soft'))for(const provider of (track.providers||[]).slice().sort((a,b)=>known(a)-known(b))){
    const headers={...(provider.servers||[])[0]?.headers};if(headers.Referer&&!headers.Origin)try{headers.Origin=new URL(headers.Referer).origin}catch{/* no origin */}
    for(const item of provider.subtitles||[]){
      if(!/^https:\/\//i.test(item.file||''))continue;
      const entry={url:item.file,language:String(item.language||'und'),label:String(item.label||item.language||'').replace(/\.(?:vtt|srt|ass)$/i,'').trim()||'자막',format:String(item.format||'vtt').toLowerCase()};
      if(tracks.some(other=>other.url===entry.url||`${other.language}|${other.label}`===`${entry.language}|${entry.label}`))continue;
      miruroTrackHeaders.set(entry.url,headers);tracks.push(entry);
    }
  }
  return {tracks,referer:''};
}
async function resolveMiruroEpisode(episode){
  const root=await miruroApi(`anime/${episode.animeId}/episodes/${episode.number}/play`),servers=[];
  for(const track of root.tracks||[]){
    if(!MIRURO_KINDS[track.track])continue;
    for(const provider of track.providers||[])for(const server of provider.servers||[]){
      const tracks=(provider.subtitles||[]).filter(item=>/^https:\/\//i.test(item.file||'')).map(item=>({url:item.file,language:String(item.language||'und'),label:String(item.label||item.language||'').replace(/\.(?:vtt|srt|ass)$/i,'').trim()||'자막',format:String(item.format||'vtt').toLowerCase()}));
      // An "ssub" video without any subtitle file has English burned in after all (every one of "Your Name."'s does).
      const kind=MIRURO_KINDS[track.track]==='soft'&&!tracks.length?'sub':MIRURO_KINDS[track.track];
      const stream=(server.streams||[]).find(item=>item.format==='hls'&&/^https:/i.test(item.url||'')),label=`${kind.toUpperCase()} - ${provider.provider} ${server.server}`;
      // Some segment hosts also want the Origin of the Referer (kickassanime's), which the list leaves out.
      const headers={...server.headers};if(headers.Referer&&!headers.Origin)try{headers.Origin=new URL(headers.Referer).origin}catch{/* no origin */}
      tracks.forEach(item=>miruroTrackHeaders.set(item.url,headers));
      if(stream&&!servers.some(item=>item.label===label))servers.push({label,kind,provider:provider.provider,url:stream.url,headers,tracks});
    }
  }
  if(!servers.length)throw new Error('이 회차는 Miruro에서 재생할 수 있는 영상이 없습니다.');
  const known=provider=>{const index=MIRURO_PROVIDERS.indexOf(provider);return index<0?MIRURO_PROVIDERS.length:index};
  const clean=server=>['raw','soft'].includes(server.kind),english=server=>server.kind==='soft'&&server.tracks.some(isEnglishTrack);
  // A SOFT server with a Korean file of its own comes first, like a Korean Re:Anime track.
  const korean=server=>server.kind==='soft'&&server.tracks.some(isKoreanTrack);
  const kindRank=server=>korean(server)?0.5:episode.prefer==='raw'?(clean(server)?1:server.kind==='sub'?2:3):(english(server)?1:server.kind==='sub'?2:clean(server)?3:4);
  const rank=server=>(server.label===episode.server?0:kindRank(server)*100)+(server.provider===miruroWorkingProvider?0:10)+known(server.provider);
  const result=async(server,extra={})=>{
    server.tracks.forEach(track=>miruroTrackHeaders.set(track.url,server.headers));
    const stream={url:server.url,headers:server.headers,referer:server.headers.Referer||'',servers:servers.map(({label,kind})=>({label,kind})),server:server.label,subtitleTracks:server.tracks,...extra};
    // Only a Korean file is applied by itself, as with Re:Anime; other languages wait in the track list.
    const track=server.kind!=='soft'?null:server.tracks.find(isKoreanTrack);
    if(track)try{const file=subtitleResult(await saveRemoteSubtitle(track.url,remoteTrackOptions(track.url)));Object.assign(stream,{subtitleUrl:file.url,subtitlePath:file.path,subtitleAss:file.assUrl?{url:file.assUrl,path:file.assPath}:null,subtitleLabel:`Miruro ${track.label} 자막`,subtitleTrack:track.url})}catch{/* the track list still offers it */}
    return stream;
  };
  const selected=await selectMiruroServer(servers.slice().sort((a,b)=>rank(a)-rank(b)),{
    preferred:episode.server||'',excluded:episode.failedServers||[],priority:kindRank,
    probe:(server,signal)=>hlsProbe(server.url,server.headers,{signal})
  });
  miruroWorkingProvider=selected.server.provider;
  return result(selected.server,episode.download?{program:selected.probe.program,mirror:true}:{hls:true});
}
// The best variant of an HLS playlist and the speed of one of its segments (KB/s). The variant is FFmpeg's program id
// (variants in playlist order), so a download fetches one quality instead of all of them (Miruro masters list 1080p,
// 720p and 360p).
async function hlsProbe(url,headers={},options={}){
  const get=async(target,timeout)=>{const response=await fetch(target,{signal:options.signal?AbortSignal.any([options.signal,AbortSignal.timeout(timeout)]):AbortSignal.timeout(timeout),headers:{'User-Agent':LINKKF_UA,...headers}});if(!response.ok)throw new Error(`HTTP ${response.status}`);return response};
  const response=await get(url,6000),master=await response.text();url=response.url||url;
  if(!master.trimStart().startsWith('#EXTM3U'))throw new Error('올바른 HLS 재생목록이 아닙니다.');
  const variants=[...master.matchAll(/#EXT-X-STREAM-INF:([^\r\n]*)\r?\n\s*([^\r\n#][^\r\n]*)/g)].map(match=>({height:Number(match[1].match(/RESOLUTION=\d+x(\d+)/)?.[1])||0,bandwidth:Number(match[1].match(/BANDWIDTH=(\d+)/)?.[1])||0,uri:match[2].trim()}));
  const program=variants.length?variants.reduce((best,item,index)=>(item.height-variants[best].height||item.bandwidth-variants[best].bandwidth)>0?index:best,0):null;
  let base=program==null?url:new URL(variants[program].uri,url).href,media=master;
  if(program!=null){const response=await get(base,6000);base=response.url||base;media=await response.text();}
  if(!media.trimStart().startsWith('#EXTM3U'))throw new Error('올바른 영상 재생목록이 아닙니다.');
  const segments=[...media.matchAll(/#EXTINF:([\d.]+)[^\r\n]*\r?\n(?:#[^\r\n]*\r?\n)*([^#\r\n]+)/g)].map(match=>({duration:Number(match[1]),uri:match[2].trim()}));
  if(!segments.length)throw new Error('빈 재생목록');
  const first=segments.length>4?3:0,samples=segments.slice(first,first+2);
  const speeds=[];let size=0,duration=0;
  for(const segment of samples){const started=Date.now(),bytes=(await(await get(new URL(segment.uri,base).href,6000)).arrayBuffer()).byteLength;if(!bytes)throw new Error('빈 영상 조각');size+=bytes;duration+=segment.duration;speeds.push(bytes/1024/Math.max(.05,(Date.now()-started)/1000));}
  const bitrate=program==null?0:variants[program].bandwidth;
  return {program:variants.length>1?program:null,speed:Math.min(...speeds),requiredSpeed:Math.max(bitrate/8/1024,duration?size/1024/duration:0)*1.5};
}

// The Korean sites (애니24, 링크애니) find a keyword only as it is spaced: "스파이패밀리" finds nothing of "스파이 패밀리".
// A Korean query that found nothing is searched again by three pieces of it (its start, middle and end: three letters
// each, two for a short query), and of what they find, the titles holding the whole query, spaces aside, are kept.
const spaceKey=value=>String(value||'').normalize('NFKC').toLowerCase().replace(/\s+/g,'');
async function searchIgnoringSpaces(query,search,titles){
  const wanted=spaceKey(query),letters=[...wanted];if(!hasHangul(query)||letters.length<3)return [];
  const size=letters.length>=5?3:2,piece=at=>letters.slice(at,at+size).join('');
  const pieces=[...new Set([0,Math.floor((letters.length-size)/2),letters.length-size].map(piece))].filter(text=>text!==String(query).trim());
  const found=new Map();
  for(const list of await Promise.all(pieces.map(text=>search(text).catch(()=>[]))))
    for(const item of list)if(!found.has(item.mal_id)&&titles(item).some(title=>title&&spaceKey(title).includes(wanted)))found.set(item.mal_id,item);
  return [...found.values()];
}
// --- 애니24 (ani.ohli24.com) ----------------------------------------------------------------------------------------
// A Korean site whose videos mostly have the Korean subtitle burned in. Its pages are read with Chromium's network
// stack (Electron's net): the connection Node's own TLS makes to it is cut off on Korean lines, Chromium's is not.
// It is a Laravel + Inertia app: each page carries what it shows as JSON (<script data-page="app">), read here
// rather than its markup. Boards: /방영중 (every airing show on one page; a keyword is not applied there), /완결 and
// /극장판 (24 a page, ?page=N, ?keyword= searches the board). A series is /c/<title> (its info rows, story and
// episodes, 100 a page); an episode is /e/<title N화>, its player (cdndania / michealcdn, FirePlayer) in
// playing.body.url.
// It took the place of www.ohli24.net, a copy no longer kept up (episodes missing, dates off): a series or episode
// saved from there (내 목록, 시청 기록, downloads) is found again here by its title.
// In November 2026 ani.ohli24.com began answering every address with HTTP 451 (Cloudflare 1026); the same site is served
// at a101.ohli24.com (its own next-page links name it). a101.ohli24.net is the other, older engine (/ing, /<id>/<title>.html),
// not this one. Requests go to OHLI24_WEB. The addresses the app keeps for a series and an episode (내 목록, 시청 기록,
// downloads, the phone's sync: all keyed by them) stay on OHLI24_ID, as they were saved; ohliLive() turns one into the
// site's address of now when it is fetched or opened. A later move changes OHLI24_WEB only.
const OHLI24_WEB='https://a101.ohli24.com',OHLI24_ID='https://ani.ohli24.com',OHLI24_OLD=/^https?:\/\/(?:www\.)?ohli24\.net\//i;
const OHLI24_HOST=/^https?:\/\/(?:(?:ani|www|a\d+)\.)?ohli24\.com(?=[/?#]|$)/i;
const ohliLive=url=>String(url||'').replace(OHLI24_HOST,OHLI24_WEB);
async function ohliFetch(url){
  const response=await net.fetch(ohliLive(url),{signal:AbortSignal.timeout(30000),headers:{'User-Agent':LINKKF_UA,Accept:'text/html,application/xhtml+xml','Accept-Language':'ko-KR,ko;q=0.9',Referer:`${OHLI24_WEB}/`}});
  if(!response.ok)throw new Error(`애니24 HTTP ${response.status}`);
  return response.text();
}
async function ohliPage(url){
  const json=(await ohliFetch(url)).match(/<script data-page="app" type="application\/json">([\s\S]*?)<\/script>/)?.[1];
  if(!json)throw new Error('애니24 페이지를 읽지 못했습니다.');
  return JSON.parse(json).props||{};
}
const ohliPath=(...parts)=>`${OHLI24_ID}/${parts.map(part=>encodeURIComponent(part)).join('/')}`;
const ohliText=html=>String(html||'').replace(/<br\s*\/?>/gi,'\n').replace(/<[^>]+>/g,'').replace(/&nbsp;/g,' ').replace(/&lt;/g,'<').replace(/&gt;/g,'>').replace(/&quot;/g,'"').replace(/&#39;/g,"'").replace(/&amp;/g,'&').split('\n').map(line=>line.trim()).filter(Boolean).join('\n');
const ohliInfo=item=>Object.fromEntries(Array.isArray(item?.metadata?.info_rows)?item.metadata.info_rows:[]);
// "2025-10-29T10:14:25+09:00" / "2025-10-25T08:49:54.000000Z" → the day in Korea.
const ohliDay=value=>{const time=Date.parse(value||'');return Number.isFinite(time)?new Date(time+9*3600000).toISOString().slice(0,10):''};
// A series as the app lists it, from a series page's comic, a board's card (comics.data) or the airing list's shorter
// one (title, thumbnail, date, eps "63화"). A board card (since November 2026) has no category, count or tags: it has
// main_left (the year, or the last episode's day "2026-11-23") and main_right ("49화", a movie's runtime "42분"), and
// its genres as a list.
function ohliAnime(item){
  const slug=String(item.slug||item.title||''),info=ohliInfo(item),right=String(item.main_right||'');
  const count=Number(item.episodes_count)||Number(String(item.eps||'').match(/\d+/)?.[0])||Number(right.match(/^(\d+)\s*화$/)?.[1])||null;
  const movie=item.category==='극장판'||/^\d+\s*분$/.test(right);
  const genres=(Array.isArray(item.genres)?item.genres.map(genre=>String(genre?.name??genre).trim()):String(item.tags_string||'').split(',').map(name=>name.trim())).filter(Boolean).map(name=>({name}));
  return {provider:'ohli24',id:slug,mal_id:`ohli24:${slug}`,title:String(item.title||slug),title_english:'',title_japanese:String(item.original_title||info['원제']||''),
    images:{webp:{large_image_url:item.thumbnail?`${OHLI24_WEB}/storage/${item.thumbnail}`:''}},score:Number(item.rating)||null,year:String(info['방영일']||info['상영일']||item.published_at||item.main_left||'').match(/\d{4}/)?.[0]||'',
    type:movie?'Movie':'TV',episodes:Number(item.episode_total)||count,availableEpisodes:count,totalEpisodes:Number(item.episode_total)||null,status:String(item.category||(item.eps?'방영중':'')),
    synopsis:ohliText(item.description),genres,studios:[],url:ohliPath('c',slug)};
}
// A board's cards carry no category: the board names it (완결, 극장판).
async function ohliBoard(board,page=1,keyword=''){
  const url=new URL(ohliPath(board));if(page>1)url.searchParams.set('page',String(page));if(keyword)url.searchParams.set('keyword',keyword);
  const comics=(await ohliPage(url.href)).comics||{};
  return {data:(comics.data||[]).map(item=>ohliAnime({category:board,...item})),done:!comics.next_page_url};
}
async function ohliAiring(){return ((await ohliPage(ohliPath('방영중'))).items||[]).map(ohliAnime)}
// The whole catalog: the airing shows first, then the finished ones a page at a time (latest update first); movies
// from their own board.
async function ohliBrowse(page=1,format=''){
  if(format==='Movie')return ohliBoard('극장판',page);
  return page<=1?{data:await ohliAiring(),done:false}:ohliBoard('완결',page-1);
}
// 인기 순위: the site keeps no views (a sort it does not know falls back to update-desc), so its "별점 높은순" (a
// weighted rating) front pages are ranked by how many people rated each show. Kept for an hour. Board cards no longer
// carry rating_count or rating (November 2026): the sort is stable, so the site's own rating order then stands.
let ohliPopularCache=null;
async function ohliPopular(){
  if(ohliPopularCache&&Date.now()-ohliPopularCache.time<60*60*1000)return ohliPopularCache.data;
  const pages=await Promise.all([1,2,3,4,5].map(page=>ohliPage(`${OHLI24_WEB}/?sort=rating-desc&page=${page}`).then(root=>root.comics?.data||[],()=>[])));
  const seen=new Set(),items=pages.flat().filter(item=>!seen.has(item.slug)&&seen.add(item.slug));
  if(!items.length)throw new Error('애니24 별점 순위를 불러오지 못했습니다.');
  const data=items.sort((a,b)=>(Number(b.rating_count)||0)-(Number(a.rating_count)||0)||(Number(b.rating)||0)-(Number(a.rating)||0)).map(ohliAnime);
  ohliPopularCache={time:Date.now(),data};return data;
}
// A search: the finished and movie boards search themselves (spaced as typed: searched again by pieces when nothing
// is found); the airing board lists every airing show, matched here.
async function ohliSearch(query){
  const wanted=spaceKey(query);
  const boards=keyword=>Promise.all(['완결','극장판'].map(board=>ohliBoard(board,1,keyword).then(result=>result.data,()=>[]))).then(lists=>lists.flat());
  const [airing,listed]=await Promise.all([ohliAiring().catch(()=>[]),boards(query)]);
  const searched=listed.length?listed:await searchIgnoringSpaces(query,boards,item=>[item.title]);
  const found=new Map();
  for(const item of [...airing.filter(item=>spaceKey(item.title).includes(wanted)),...searched])if(!found.has(item.mal_id))found.set(item.mal_id,item);
  return [...found.values()];
}
// The AniList entry of a 애니24 series, by its original (Japanese) title and air year: AniSkip finds OP/ED times by it
// (and MAL id). AniList also matches native titles; an exact match of the same year wins, then the same title, then
// the same year. Remembered for the session; a lookup that failed (AniList allows only so many requests a minute, and
// answers 429 past that: waited for once) is not, so playing the episode asks again.
const ohliAnilistCache=new Map();
async function ohliAnilist(native,year){
  const key=`${native}|${year}`;if(!native)return null;if(ohliAnilistCache.has(key))return ohliAnilistCache.get(key);
  const query='query($search:String){Page(perPage:10){media(search:$search,type:ANIME){id idMal seasonYear startDate{year} title{native}}}}';
  const lookup=(async()=>{
    // Only an entry with the same original title counts (seasons written either way: "2期" / "第2期"), the one of the air
    // year first. A show that merely aired the same year is another work: its id gave the episode that work's OP/ED times.
    const list=(await anilist(query,{search:native}))?.Page?.media||[],same=item=>titleCompareKey(item.title?.native||'')===titleCompareKey(native)||(workTitleKey(native)&&workTitleKey(item.title?.native||'')===workTitleKey(native)),inYear=item=>Number(year)&&(item.seasonYear||item.startDate?.year)===Number(year);
    const found=list.find(item=>same(item)&&inYear(item))||list.find(same)||null;
    return found?{anilistId:found.id,malId:found.idMal||null}:null;
  })();
  ohliAnilistCache.set(key,lookup);lookup.catch(()=>ohliAnilistCache.delete(key));
  return lookup.catch(()=>null);
}
// AniList's entries for a title (native, English or romaji), with what tells them apart: a 429 (its per-minute limit)
// is waited out once, as in ohliAnilist.
async function searchAnilist(search){
  const query='query($search:String){Page(perPage:10){media(search:$search,type:ANIME){id idMal format episodes seasonYear startDate{year} synonyms title{native english romaji}}}}';
  return (await anilist(query,{search:String(search).replace(/…/g,'...')}))?.Page?.media||[];
}
// The other sites' tracks (RE:Anime's, Miruro's) of any site's episode, by its AniList entry (see cross-site-tracks.cjs).
const otherSiteTracksFor=(anime={},episode={})=>crossSiteTracks.tracks({...anime,provider:anime?.provider||episode?.provider||''},episode).then(result=>result.tracks||[]);
// The Korean sites' files of it (애니24, 링크애니, Linkkf: slower, asked apart), and both lists together.
const koreanSiteTracksFor=(anime={},episode={})=>crossSiteTracks.koreanSiteTracks({...anime,provider:anime?.provider||episode?.provider||''},episode);
const allOtherSiteTracksFor=async(anime={},episode={})=>{const [fast,korean]=await Promise.all([otherSiteTracksFor(anime,episode).catch(()=>[]),koreanSiteTracksFor(anime,episode).catch(()=>[])]);return [...fast,...korean]};
// Another site's Korean track of the episode: RE:Anime's or Miruro's, else (only then waited for) a Korean site's file.
const otherSiteKoreanTrack=async(anime={},episode={})=>(await otherSiteTracksFor(anime,episode).catch(()=>[])).find(isKoreanTrack)||(await koreanSiteTracksFor(anime,episode).catch(()=>[])).find(isKoreanTrack)||null;
const crossSiteAnilistFile=()=>path.join(app.getPath('userData'),'cross-site-anilist.json');
// The Korean sites' subtitle files of the same episode (see korean-site-subtitles.cjs), always asked beside RE:Anime's
// and Miruro's tracks. 애니24 and 링크애니 are searched by the work's Korean title and checked on the show's page;
// Linkkf's catalog (only when it is on disk already: it is not fetched whole for this) names the AniList entry.
const koreanSiteFile=()=>path.join(app.getPath('userData'),'korean-site-subtitles.json');
const koreanSiteSubtitles=createKoreanSiteSubtitles({
  koreanTitles:anime=>hasHangul(anime.title)?[anime.title]:koreanTitleCandidates(anime.title||'',anime).catch(()=>[]),
  readCache:()=>{try{return JSON.parse(fs.readFileSync(koreanSiteFile(),'utf8'))||{}}catch{return {}}},
  writeCache:value=>writeCacheFile(koreanSiteFile(),JSON.stringify(value)),
  sites:{
    ohli24:{
      search:async titles=>(await Promise.all([...new Set(titles)].slice(0,3).map(title=>ohliSearch(title).catch(()=>[])))).flat().map(item=>({ref:item.url,title:item.title})),
      detail:async ref=>{const {data,episodes}=await ohliDetail({provider:'ohli24',url:ref,title:''});return {anilistId:data.anilistId||null,native:data.title_japanese||'',episodes}},
      subtitle:episode=>ohliEpisodeSubtitle(episode)
    },
    linkani:{
      search:async titles=>(await Promise.all([...new Set(titles)].slice(0,3).map(title=>linkaniFetch(`${LINKANI_WEB}/view/?wd=${encodeURIComponent(title)}`).then(linkaniItems,()=>[])))).flat().map(item=>({ref:item.url,title:item.title})),
      detail:async ref=>{const {data,episodes}=await linkaniDetail({provider:'linkani',url:ref,title:''});return {anilistId:data.anilistId||null,native:data.title_japanese||'',episodes}},
      subtitle:episode=>linkaniEpisodeSubtitle(episode)
    },
    linkkf:{
      byAnilist:(anilistId,native)=>{const key=workTitleKey(native||''),item=catalogIndex('linkkf').items.find(item=>Number(item.anilistId)===Number(anilistId)||(key&&workTitleKey(item.title_japanese||'')===key));return item?.id||null},
      detail:async ref=>{const item=catalogIndex('linkkf').items.find(entry=>String(entry.id)===String(ref))||{};return {anilistId:item.anilistId||null,native:item.title_japanese||'',episodes:(await linkkfServers(ref))[0]?.episodes||[]}},
      // The subtitle comes only with the player page (a hidden window, 15 s at most), in a session of its own.
      subtitle:async episode=>{const stream=await resolveLinkkfStream(episode,{partition:'lilac-korean-site'});return stream?.subtitlePath?{path:stream.subtitlePath,url:stream.subtitleUrl,assPath:stream.subtitleAss?.path||null,assUrl:stream.subtitleAss?.url||null}:null}
    }
  }
});
const crossSiteTracks=createCrossSiteTracks({
  koreanSites:request=>koreanSiteSubtitles.tracks(request),
  searchAnilist,
  reanimeTracks:(anilistId,number)=>reanimeSubtitleTracks({anilistId,number,dub:false}),
  miruroId:(anilistId,titles)=>miruroIdByAnilist(anilistId,titles),
  miruroTracks:(miruroId,number)=>miruroSubtitleTracks(miruroId,number),
  readCache:()=>{try{return JSON.parse(fs.readFileSync(crossSiteAnilistFile(),'utf8'))||{}}catch{return {}}},
  writeCache:value=>writeCacheFile(crossSiteAnilistFile(),JSON.stringify(value))
});
// An episode's label on the Korean sites (애니24, 링크애니): "12화", "9.5화", or a special ("OVA 1화", "SP 노벨 히로인즈",
// "특별편"). A special has no episode number of its own: read as one, "OVA 1화" was 1화 a second time (listed twice,
// saved over 1화, given 1화's OP/ED times). It keeps its label as its name instead, and special: true.
const SPECIAL_EPISODE=/^\s*(?:OVA|OAD|ONA|SP|SPECIAL|스페셜|특별편?|번외편?|극장판)(?![a-z])/i;
// The number a label gives: one marked as an episode's ("12화", "5회", "제3화", "EP 3", "#3") or the label itself
// ("12", "12-13", "12 END", "12 (完)"). A number inside an episode's own title ("80000대장경") is part of the title,
// not its number: read as one, the 5th episode was 80000화.
function episodeLabelNumber(label){
  const text=String(label||'').trim(),marked=text.match(/(\d+(?:\.\d+)?)\s*[화회話]/)||text.match(/^(?:제|ep(?:isode)?\.?|#)\s*(\d+(?:\.\d+)?)/i);
  if(marked)return Number(marked[1])||null;
  const lead=text.match(/^(\d+(?:\.\d+)?)([\s\S]*)$/);if(!lead)return null;
  const rest=lead[2].replace(/[([{【][^)\]}】]*[)\]}】]/g,'').replace(/\b(?:end|final|fin)\b|完|끝|最終/gi,'');
  return /\p{L}/u.test(rest)?null:Number(lead[1])||null;
}
function episodeLabelInfo(label){
  const text=String(label||'').trim();
  if(SPECIAL_EPISODE.test(text))return {name:text.replace(/\s*화\s*$/,''),number:null,special:true};
  const number=episodeLabelNumber(text);
  return {name:number?String(number):text||'1',number};
}
// An episode listed by its title alone ("팔만대장경") is numbered by its place in the site's order: the one after the
// numbered episode before it (1 at the start). Specials keep no number.
function numberTitledEpisodes(episodes){
  let last=0;
  for(const episode of episodes){if(episode.special)continue;if(!episode.number)episode.number=Math.floor(last)+1;last=episode.number}
  return episodes;
}
// A series: what it is (원제, 장르, 방영일, 총화수 in its info rows), its story and every episode (100 a page). One saved
// from www.ohli24.net (its url there) is opened here by its title, or found by a search for it.
async function ohliDetail(anime){
  const own=/^https?:\/\/(?:(?:ani|www|a\d+)\.)?ohli24\.com\/c\//i.test(anime.url||''),slug=own?decodeURIComponent(new URL(anime.url).pathname.slice(3)):String(anime.title||anime.id||'');
  let props;
  try{props=await ohliPage(ohliPath('c',slug));if(!props.comic)throw new Error('애니24에서 이 작품을 찾지 못했습니다.')}
  catch(error){if(own)throw error;const hit=(await ohliSearch(slug)).find(item=>titleCompareKey(item.title)===titleCompareKey(slug));if(!hit)throw error;props=await ohliPage(hit.url)}
  const comic=props.comic,info=ohliInfo(comic),list=[...(props.episodes?.data||[])];
  // The AniList lookup and the rest of a long series' episode pages (원피스: 13) go out together, not one after another.
  const native=String(comic.original_title||info['원제']||anime.title_japanese||''),idsLookup=native&&!hasHangul(native)?ohliAnilist(native,String(info['방영일']||'').match(/\d{4}/)?.[0]):Promise.resolve(null);
  const pages=Array.from({length:Math.max(0,Number(props.episodes?.last_page||1)-1)},(_,index)=>index+2);
  for(const more of await Promise.all(pages.map(page=>ohliPage(`${ohliPath('c',comic.slug)}?page=${page}`))))list.push(...(more.episodes?.data||[]));
  // The site's order (sort: 100 a numbered episode) is kept for what it cannot tell apart; the numbered episodes come
  // first by number, the specials (OVA, SP) after them. A special between episodes keeps its own number (9.5화 is
  // 9.5, not 5), so it is listed, played and saved apart from the episode its number ends in.
  // An episode titled by name alone ("80000대장경") takes its number from its address (/e/<title N화>), or else from
  // its place in the site's order.
  const listed=list.map(item=>{
    const info=episodeLabelInfo(item.title),fromSlug=!info.number&&!info.special&&Number(String(item.slug||'').match(/(\d+(?:\.\d+)?)\s*화\s*$/)?.[1]);
    return {...info,...(fromSlug?{number:fromSlug}:{}),url:ohliPath('e',item.slug),dub:false,provider:'ohli24',order:Number(item.sort)||0,...(ohliDay(item.published_at)?{airedDate:ohliDay(item.published_at)}:{})};
  });
  numberTitledEpisodes(listed.slice().sort((a,b)=>a.order-b.order));
  const episodes=listed.sort((a,b)=>Number(Boolean(a.special))-Number(Boolean(b.special))||(a.number||0)-(b.number||0)||a.order-b.order).map(({order,...episode})=>episode);
  // A movie is its one episode, whatever the site calls it ("14기", the movie's own title): 1화, as before.
  if(comic.category==='극장판'&&episodes.length===1){const [only]=episodes;delete only.special;Object.assign(only,{name:'1',number:1})}
  // Waited for briefly: AniList allows 30 requests a minute and past that answers 429, waited out for up to 15 s (the
  // page took 16 s). OP/ED times and downloads look the ids up again by the original title (see oped:get).
  const ids=await Promise.race([idsLookup,new Promise(resolve=>setTimeout(resolve,1500,null))]);
  if(ids)for(const episode of episodes)if(!episode.special)Object.assign(episode,ids);
  const card=ohliAnime({...comic,episodes_count:episodes.length});
  const data={...anime,...(ids||{}),title:card.title,title_japanese:native,images:card.images.webp.large_image_url?card.images:anime.images,synopsis:card.synopsis||anime.synopsis||'',genres:card.genres.length?card.genres:(String(info['장르']||'').split(',').map(name=>name.trim()).filter(Boolean).map(name=>({name}))),
    year:card.year||anime.year||'',aired:String(info['방영일']||''),type:card.type,status:card.status,url:card.url,availableEpisodes:Math.max(0,...episodes.map(episode=>Number.isInteger(episode.number)?episode.number:0)),totalEpisodes:card.totalEpisodes,episodes:card.totalEpisodes||episodes.length};
  return {data,episodes,unavailable:!episodes.length};
}
// The best variant of a master playlist. Its segments come from a different host each (ohli1…7ncloud5-nocdn.xyz), so
// a download fetches them itself, six at a time (mirror), as Miruro's: FFmpeg opens a new connection for every one.
function ohliVariant(text,base,userAgent){
  if(!String(text).startsWith('#EXTM3U'))throw new Error('애니24 영상 재생목록을 받지 못했습니다.');
  const variants=[...text.matchAll(/#EXT-X-STREAM-INF:([^\r\n]*)\r?\n\s*([^\r\n#][^\r\n]*)/g)].map(match=>({bandwidth:Number(match[1].match(/BANDWIDTH=(\d+)/)?.[1])||0,url:new URL(match[2].trim(),base).href}));
  if(!variants.length)throw new Error('애니24 영상 화질 목록이 없습니다.');
  return {url:variants.sort((a,b)=>b.bandwidth-a.bandwidth)[0].url,headers:{'User-Agent':userAgent},referer:'',hls:true,mirror:true};
}
// The player (cdndania / michealcdn, FirePlayer) read without opening it: its page names the episode's subtitle file
// (var playerjsSubtitle = "[뉴게임01]https://…/뉴게임01.srt"), and its getVideo answer has a signed master playlist
// (securedLink, master.m3u8?md5=…&expires=…) that opens without the page's cookie. Two requests at once, ~0.5 s,
// instead of the page loading in a hidden window (~2.5 s).
async function ohliStreamDirect(playerUrl){
  const origin=new URL(playerUrl).origin,hash=new URL(playerUrl).pathname.split('/').filter(Boolean).pop(),signal=AbortSignal.timeout(20000);
  const [html,info]=await Promise.all([
    net.fetch(playerUrl,{signal,headers:{'User-Agent':LINKKF_UA,Referer:`${OHLI24_WEB}/`}}).then(response=>response.ok?response.text():''),
    net.fetch(`${origin}/player/index.php?data=${encodeURIComponent(hash)}&do=getVideo`,{method:'POST',signal,headers:{'User-Agent':LINKKF_UA,'X-Requested-With':'XMLHttpRequest','Content-Type':'application/x-www-form-urlencoded; charset=UTF-8',Referer:playerUrl,Origin:origin},body:`hash=${encodeURIComponent(hash)}&r=${encodeURIComponent(`${OHLI24_WEB}/`)}`}).then(response=>response.json())]);
  if(!info?.hls||!/^https?:\/\//i.test(info.securedLink||''))throw new Error('애니24 플레이어가 재생목록을 주지 않았습니다.');
  const stream=ohliVariant(await (await net.fetch(info.securedLink,{signal,headers:{'User-Agent':LINKKF_UA}})).text(),info.securedLink,LINKKF_UA);
  const listed=String(html.match(/playerjsSubtitle\s*=\s*"([^"]*)"/)?.[1]||''),files=[...listed.matchAll(/(?:\[[^\]]*\])?\s*(https?:\/\/[^,\s]+)/g)].map(match=>match[1]);
  return {...stream,subtitle:await ohliSubtitleFile(files,playerUrl,(url,options)=>net.fetch(url,options))};
}
// The player page opened hidden, when it cannot be read directly: its master playlist (master.txt) is handed only to
// the page (the cookie it sets, its own headers), read in its session; the variant playlists and segments are open.
async function ohliStream(playerUrl){
  try{return await ohliStreamDirect(playerUrl)}catch{/* the page itself below */}
  return ohliStreamFromPage(playerUrl);
}
async function ohliStreamFromPage(playerUrl){
  const win=new BrowserWindow({show:false,width:960,height:640,webPreferences:{partition:'persist:lilac-ohli24',contextIsolation:true,nodeIntegration:false,sandbox:true,autoplayPolicy:'no-user-gesture-required',backgroundThrottling:false}});
  const ses=win.webContents.session;let master=null,headers=null,media=null,found=()=>{};
  // Done the moment the player asks for its playlist (or a video file), not at the next poll.
  const seen=new Promise(resolve=>{found=resolve});
  // Only this page's requests: two pages resolved at once (the player and the next episode made ready) share the session.
  const unhook=hookSendHeaders(ses,win.webContents.id,details=>{
    if(!master&&/\/master\.txt(?:$|\?)|\.m3u8(?:$|\?)/i.test(details.url)){master=details.url;headers=details.requestHeaders;found()}
    else if(!media&&details.resourceType==='media'&&/\.mp4(?:$|\?)/i.test(details.url)){media=details.url;found()}
  });
  let nudge=null,timer=null;
  try{
    win.loadURL(playerUrl,{httpReferrer:`${OHLI24_WEB}/`,userAgent:LINKKF_UA}).catch(()=>{});
    // A player waiting for a click is started every 2 s; it is given 30 s in all.
    nudge=setInterval(()=>win.webContents.mainFrame.executeJavaScript(`try{window.jwplayer?.().play?.()}catch{};document.querySelectorAll('video').forEach(v=>{v.muted=true;v.play().catch(()=>{})})`,true).catch(()=>{}),2000);
    await Promise.race([seen,new Promise(resolve=>{timer=setTimeout(resolve,30000)})]);
    if(!master&&!media)throw new Error('애니24 영상 주소를 찾지 못했습니다.');
    const subtitle=await ohliCaption(win,playerUrl);
    if(!master)return {url:media,headers:{'User-Agent':LINKKF_UA,Referer:playerUrl},referer:playerUrl,subtitle};
    const userAgent=headers?.['User-Agent']||LINKKF_UA;
    const text=await (await ses.fetch(master,{headers:{'User-Agent':userAgent,Accept:'*/*','Accept-Language':headers?.['Accept-Language']||'ko'}})).text();
    return {...ohliVariant(text,master,userAgent),subtitle};
  }finally{clearInterval(nudge);clearTimeout(timer);unhook();if(!win.isDestroyed())win.destroy()}
}
// A session has one onSendHeaders listener; a second one replaced the first, and its removal took the other page's away
// (each then waited its 30 s for nothing). The session's listener hands each request to the page it came from.
const sendHeaderHooks=new Map();
function hookSendHeaders(ses,webContentsId,handler){
  let handlers=sendHeaderHooks.get(ses);
  if(!handlers){handlers=new Map();sendHeaderHooks.set(ses,handlers);ses.webRequest.onSendHeaders({urls:['*://*/*']},details=>handlers.get(details.webContentsId)?.(details))}
  handlers.set(webContentsId,handler);
  return ()=>{handlers.delete(webContentsId);if(!handlers.size&&sendHeaderHooks.get(ses)===handlers){sendHeaderHooks.delete(ses);ses.webRequest.onSendHeaders(null)}};
}
// Most videos have the Korean subtitle in the picture; an older raw one ("[Ohys-Raws] New Game! - 01") comes clean, and
// the player puts the Korean subtitle over it from a file: a captions track of its playlist (an SRT on the player's
// host, michealcdn.com/subtitles/2016/뉴게임01.srt). Its bytes are kept as they are (an old SRT can be EUC-KR, which
// readSubtitleText reads). Nothing when the player has none or the file does not come.
async function ohliCaption(win,playerUrl){
  const files=await win.webContents.mainFrame.executeJavaScript(`(()=>{try{const item=window.jwplayer?.().getPlaylist?.()?.[0]||{};return [...(item.tracks||[]),...(item.sources||[]).flatMap(source=>source.tracks||[])].filter(track=>/^(captions|subtitles)$/i.test(track.kind||'')&&track.file).map(track=>String(track.file))}catch{return []}})()`,true).catch(()=>[]);
  return ohliSubtitleFile(files,playerUrl,(url,options)=>win.webContents.session.fetch(url,options));
}
// The first of these subtitle files that comes, as {data, ext}.
async function ohliSubtitleFile(files,playerUrl,fetcher){
  for(const file of new Set(files)){
    try{
      const url=new URL(file,playerUrl).href,response=await fetcher(url,{signal:AbortSignal.timeout(20000),headers:{'User-Agent':LINKKF_UA}});
      if(!response.ok)continue;
      const data=Buffer.from(await response.arrayBuffer()),head=data.subarray(0,4096).toString('utf8').replace(/^﻿/,'').trimStart();
      if(!data.length||data.length>=20*1024*1024||/^<(?:!doctype|html|head)/i.test(head))continue;
      const ext=/^webvtt/i.test(head)?'.vtt':/\[script info\]/i.test(head)?'.ass':/<sami/i.test(head)?'.smi':head.includes('-->')?'.srt':'';if(!ext)continue;
      return {data,ext};
    }catch{/* the next track */}
  }
  return null;
}
// An episode's player: from its page's data, or the iframe of a www.ohli24.net page (saved in 시청 기록 before 애니24
// moved) while that site still answers.
async function resolveOhliEpisode(episode){
  let player='';
  if(OHLI24_OLD.test(episode.url||'')){const $=cheerio.load(await ohliFetch(episode.url));player=absoluteUrl($('iframe#video').attr('src')||$('iframe[src*="cdndania"]').attr('src')||$('iframe[src]').first().attr('src')||'',episode.url)}
  else player=String((await ohliPage(episode.url)).playing?.body?.url||'');
  if(!/^https?:\/\//i.test(player))throw new Error('이 회차의 영상 플레이어를 찾지 못했습니다.');
  const {subtitle,...stream}=await ohliStream(player);
  if(!subtitle)return {...stream,burnedKorean:true,subtitleTracks:[]};
  // Saved like the other sites' tracks and applied (and downloaded) as the episode's own Korean subtitle.
  const saved=saveProviderSubtitle('ohli24',subtitle.data,subtitle.ext);
  return {...stream,burnedKorean:false,subtitleTracks:[],subtitleUrl:saved.url,subtitlePath:saved.path,subtitleAss:saved.assUrl?{url:saved.assUrl,path:saved.assPath}:null,subtitleLabel:'애니24 한국어 자막'};
}
// A site's subtitle file kept under subtitles/provider (its bytes as they are; see subtitleResult).
function saveProviderSubtitle(prefix,data,ext){
  const dir=path.join(app.getPath('userData'),'subtitles','provider');fs.mkdirSync(dir,{recursive:true});
  const file=path.join(dir,`${prefix}_${Date.now()}_${Math.random().toString(36).slice(2,8)}${ext}`);fs.writeFileSync(file,data);
  return subtitleResult(file);
}
// An episode's Korean subtitle file alone, for another site's episode (see koreanSiteSubtitles): read from its player
// page's list (playerjsSubtitle) without the video or a hidden window. None for a video with the subtitle in the picture.
async function ohliEpisodeSubtitle(episode){
  const player=String((await ohliPage(episode.url)).playing?.body?.url||'');if(!/^https?:\/\//i.test(player))return null;
  const response=await net.fetch(player,{signal:AbortSignal.timeout(20000),headers:{'User-Agent':LINKKF_UA,Referer:`${OHLI24_WEB}/`}});if(!response.ok)return null;
  const listed=String((await response.text()).match(/playerjsSubtitle\s*=\s*"([^"]*)"/)?.[1]||''),files=[...listed.matchAll(/(?:\[[^\]]*\])?\s*(https?:\/\/[^,\s]+)/g)].map(match=>match[1]);
  const subtitle=await ohliSubtitleFile(files,player,(url,options)=>net.fetch(url,options));
  return subtitle?saveProviderSubtitle('ohli24',subtitle.data,subtitle.ext):null;
}

// 링크애니 (linkani.tv): Linkkf's web site (a MacCMS "ewave" template), its titles in Korean and its videos with the
// Korean subtitle in the picture. It answers Chromium's requests only (Node's are cut off at the handshake), so pages
// come through net.fetch. Lists are pages of 30 cards: /list/2/ (newest update first), /label/topday/ (today's most
// watched first), /list/2/year/Y/, /list/2/class/<weekday>/ and the search /view/?wd=. A series page lists its episodes
// per tab (자막-sub, …); an episode page carries its HLS stream in player_aaaa.
const LINKANI_WEB='https://linkani.tv';
async function linkaniFetch(url){
  const response=await net.fetch(url,{signal:AbortSignal.timeout(30000),headers:{'User-Agent':LINKKF_UA,Accept:'text/html,application/xhtml+xml','Accept-Language':'ko-KR,ko;q=0.9',Referer:`${LINKANI_WEB}/`}});
  if(!response.ok)throw new Error(`링크애니 HTTP ${response.status}`);
  return response.text();
}
function linkaniItems(html){
  const $=cheerio.load(html),found=new Map();
  $('.vod-item').each((_,node)=>{
    const el=$(node),id=String(el.find('a[href*="/ani/"]').first().attr('href')||'').match(/\/ani\/(\d+)/)?.[1];
    const title=el.find('.vod-item-title').first().text().replace(/\s+/g,' ').trim();
    if(!id||!title||found.has(id))return;
    const box=el.find('[data-original]').first(),picture=box.attr('data-original')||(el.find('[style*="background-image"]').first().attr('style')||'').match(/url\(\s*['"]?([^'")]+)/i)?.[1]||'';
    const desc=el.find('.vod-item-desc').first().text().replace(/\s+/g,' ').trim(),count=desc.match(/(\d+)\s*\/\s*(\d+)/),year=desc.match(/\b(19|20)\d{2}\b/)?.[0]||'';
    found.set(id,{provider:'linkani',id,mal_id:`linkani:${id}`,title,title_english:'',images:{webp:{large_image_url:picture?absoluteUrl(picture,LINKANI_WEB):''}},score:Number(el.find('.vod-item-score').first().text().trim())||null,year,
      type:/\bMovie\b|극장판/i.test(`${desc} ${title}`)?'Movie':'TV',availableEpisodes:count?Number(count[1]):null,totalEpisodes:count?Number(count[2])||null:null,episodes:count?Number(count[1])||null:null,status:'',synopsis:'',genres:[],studios:[],url:`${LINKANI_WEB}/ani/${id}/`});
  });
  return [...found.values()];
}
async function linkaniDetail(anime){
  const $=cheerio.load(await linkaniFetch(anime.url)),field={};
  $('.detail-info-desc li').each((_,li)=>{const name=$(li).find('span').first().text().replace(/[:：\s]/g,'');if(name)field[name]={text:$(li).clone().children('span,i').remove().end().text().replace(/\s+/g,' ').trim(),links:$(li).find('a').map((_,a)=>$(a).text().trim()).get().filter(Boolean)}});
  const title=$('.detail-info-title').first().text().replace(/\s+/g,' ').trim()||anime.title;
  const poster=$('.detail-img img').attr('data-original')||$('.detail-img img').attr('src')||$('meta[property="og:image"]').attr('content')||'';
  // The page's description is "<title> 다시보기. <story>"; a series without a story has the site's own line instead.
  const synopsis=String($('meta[name="description"]').attr('content')||'').replace(/^.*?다시보기\.\s*/,'').trim().replace(/^.*(?:Linkkf 애니 TV에서|다시보기 하세요).*$/,'');
  // Each tab is a version (자막-sub, 더빙, …): the first is the series' own, the others are listed as dubs beside it.
  const tabs=$('.playlist-tab-box .tab-item').map((_,tab)=>({name:$(tab).text().trim(),target:String($(tab).attr('data-target')||'')})).get();
  const episodes=[];
  $('.ewave-playlist-content').each((index,list)=>{
    const id=$(list).attr('id')||'',tab=tabs.find(item=>item.target===`#${id}`)||tabs[index]||{name:''},dub=index>0&&!/sub|자막/i.test(tab.name)||/더빙|dub/i.test(tab.name);
    $(list).find('a[href*="/watch/"]').each((_,a)=>{
      const href=absoluteUrl($(a).attr('href'),LINKANI_WEB),info=episodeLabelInfo($(a).text().trim());
      if(!info.number&&!info.special){const fromUrl=Number(href.match(/\/k(\d+)\/?$/)?.[1])||null;if(fromUrl)Object.assign(info,{name:String(fromUrl),number:fromUrl})}
      if(!episodes.some(episode=>episode.url===href))episodes.push({...info,url:href,dub,provider:'linkani'});
    });
  });
  for(const dub of [false,true])numberTitledEpisodes(episodes.filter(episode=>episode.dub===dub));
  episodes.sort((a,b)=>Number(a.dub)-Number(b.dub)||Number(Boolean(a.special))-Number(Boolean(b.special))||(a.number||0)-(b.number||0));
  // The original title (원제, under the episode list) and the air year find the AniList entry, as 애니24's do, so AniSkip
  // has the OP/ED times; a poster taken from AniList (anilist-<id>.png) names it outright.
  const info=$('.box.tv').first(),infoText=info.text().replace(/\s+/g,' '),native=(infoText.match(/원제\s*[:：]\s*(.+?)$/)?.[1]||'').trim();
  const airYear=(infoText.match(/방영 정보\s*[:：]\s*(\d{4})/)?.[1])||(field['년']?.text||'').match(/\d{4}/)?.[0]||'';
  const posterId=Number(String(poster).match(/anilist-(\d+)\./)?.[1])||null;
  const ids=posterId?{anilistId:posterId,malId:null}:native&&!hasHangul(native)?await ohliAnilist(native,airYear):null;
  if(ids)for(const episode of episodes)if(!episode.special)Object.assign(episode,ids);
  const data={...anime,...(ids||{}),title_japanese:native||anime.title_japanese||'',title,images:{webp:{large_image_url:poster?absoluteUrl(poster,LINKANI_WEB):imageOfMain(anime)}},synopsis:synopsis||anime.synopsis||'',
    score:Number($('.ewave-star').attr('score'))||anime.score||null,genres:(field['장르']?.links||[]).map(name=>({name})),studios:(field['제작사']?.links||[]).map(name=>({name})),
    year:(field['년']?.text||'').match(/\d{4}/)?.[0]||anime.year||'',type:field['분류']?.text||anime.type||'TV',availableEpisodes:Math.max(0,...episodes.map(episode=>Number.isInteger(episode.number)?episode.number:0)),totalEpisodes:Number((field['총화수']?.text||'').match(/\d+/)?.[0])||anime.totalEpisodes||null,episodes:Number((field['총화수']?.text||'').match(/\d+/)?.[0])||episodes.filter(episode=>!episode.dub).length||null};
  return {data,episodes,unavailable:!episodes.length};
}
async function resolveLinkaniEpisode(episode){
  const html=await linkaniFetch(episode.url),raw=html.match(/var\s+player_aaaa\s*=\s*(\{[\s\S]*?\})\s*;?\s*<\/script>/)?.[1];
  let player=null;try{player=JSON.parse(raw||'')}catch{/* below */}
  const url=player?.url||player?.actual_url||'';
  if(!/^https?:\/\//i.test(url))throw new Error('이 회차의 영상 주소를 찾지 못했습니다.');
  // Most videos have the Korean subtitle in the picture; some come clean with it as a file (subtitle_url, a VTT on the
  // video's host), saved like the other sites' tracks and applied as the episode's own Korean subtitle. A file made from
  // the video carries its id (aniplayer1.site/h/da/88/da88f9…/index.m3u8 → /s/da/88/da88f9…/sub.vtt); one with another
  // id was added to a video that has the subtitle in the picture already (both would show), so it is left out.
  const stream={url,headers:{'User-Agent':LINKKF_UA,Referer:`${LINKANI_WEB}/`},referer:`${LINKANI_WEB}/`,hls:/\.m3u8(?:$|\?)/i.test(url),burnedKorean:true,subtitleTracks:[]};
  const subtitle=linkaniOwnSubtitle(player);
  if(subtitle){
    stream.burnedKorean=false;
    // No subtitle when it does not come: the Korean subtitle is searched for as for a clean video.
    const saved=await linkaniSaveSubtitle(subtitle).catch(()=>null);
    if(saved)Object.assign(stream,{subtitleUrl:saved.url,subtitlePath:saved.path,subtitleAss:saved.assUrl?{url:saved.assUrl,path:saved.assPath}:null,subtitleLabel:'링크애니 한국어 자막'});
  }
  return stream;
}
// The address of an episode's own subtitle file (player_aaaa's subtitle_url), '' when it has none or the file belongs to
// another video (see resolveLinkaniEpisode).
function linkaniOwnSubtitle(player){
  const url=player?.url||player?.actual_url||'',subtitle=/^https?:\/\//i.test(String(player?.subtitle_url||''))?player.subtitle_url:'';
  const fileId=value=>String(value||'').match(/\/[hs]\/[0-9a-f]{2}\/[0-9a-f]{2}\/([0-9a-f]{16,})\//i)?.[1]||'';
  return subtitle&&(!fileId(url)||!fileId(subtitle)||fileId(url)===fileId(subtitle))?subtitle:'';
}
async function linkaniSaveSubtitle(subtitle){
  const response=await net.fetch(subtitle,{signal:AbortSignal.timeout(20000),headers:{'User-Agent':LINKKF_UA,Referer:`${LINKANI_WEB}/`}});
  if(!response.ok)throw new Error(`자막 HTTP ${response.status}`);
  const text=(await response.text()).replace(/^﻿/,''),ext=/^webvtt/i.test(text.trimStart())?'.vtt':/\[script info\]/i.test(text)?'.ass':'.srt';
  if(!text.includes('-->')&&ext!=='.ass')throw new Error('자막 파일이 아닙니다.');
  return saveProviderSubtitle('linkani',Buffer.from(text,'utf8'),ext);
}
// An episode's own Korean subtitle file alone, for another site's episode (see koreanSiteSubtitles).
async function linkaniEpisodeSubtitle(episode){
  const raw=(await linkaniFetch(episode.url)).match(/var\s+player_aaaa\s*=\s*(\{[\s\S]*?\})\s*;?\s*<\/script>/)?.[1];
  let player=null;try{player=JSON.parse(raw||'')}catch{return null}
  const subtitle=linkaniOwnSubtitle(player);return subtitle?linkaniSaveSubtitle(subtitle):null;
}

function parseFlixSubtitleTracks(html=''){
  // Track names can contain brackets ("English [nedragrevev]"), so find the closing ']' outside strings.
  const text=String(html),start=text.search(/subtitles:\[/);if(start<0)return [];
  let end=-1,depth=0,quote='';
  for(let i=text.indexOf('[',start);i<text.length;i++){
    const c=text[i];
    if(quote){if(c==='\\')i++;else if(c===quote)quote='';continue}
    if(c==='"'||c==="'")quote=c;else if(c==='[')depth++;else if(c===']'&&--depth===0){end=i;break}
  }
  const block=end>0?text.slice(text.indexOf('[',start)+1,end):'';if(!block)return [];
  const tracks=[];
  for(const match of block.matchAll(/\{([^{}]*?url:"[^"]+"[^{}]*?)\}/g)){
    const fields={};for(const field of match[1].matchAll(/(?:^|,)\s*(url|language|label|format):"((?:\\.|[^"])*)"/g))fields[field[1]]=decodeJsString(field[2]);
    const url=String(fields.url||'').replace(/\u0026/g,'&');if(!/^https?:/i.test(url))continue;
    const language=fields.language||'und';
    tracks.push({url,language,label:fields.label||language,format:(fields.format||(/\.srt(?:$|\?)/i.test(url)?'srt':/\.ass(?:$|\?)/i.test(url)?'ass':'vtt')).toLowerCase()});
  }
  return tracks.filter((track,index,array)=>array.findIndex(x=>x.url===track.url)===index);
}
function isKoreanTrack(track){return /kor|korean|한국/i.test(`${track.language} ${track.label}`)||/^ko(?:[-_]|$)/i.test(track.language||'')||/_kor_/i.test(track.url)}
// ASS/SSA keep their original file for libass (JASSUB) rendering; every format also gets a
// WebVTT copy for the <track> fallback. Fonts extracted next to the subtitle are passed along.
function subtitleResult(file,extra={}){
  const isAss=/\.(ass|ssa)$/i.test(file),vtt=/\.srt$/i.test(file)?srtToVtt(file):/\.(smi|sami)$/i.test(file)?smiToVtt(file):isAss?assToVtt(file):file;
  const fonts=isAss?fs.readdirSync(path.dirname(file)).filter(name=>/\.(ttf|otf|ttc|woff2?)$/i.test(name)).map(name=>pathToFileURL(path.join(path.dirname(file),name)).href):[];
  return {...extra,path:vtt,url:pathToFileURL(vtt).href,assPath:isAss?file:null,assUrl:isAss?pathToFileURL(file).href:null,fonts};
}
// Downloads a remote VTT/SRT/ASS subtitle and returns the original file (see subtitleResult).
async function saveRemoteSubtitle(url,{referer='',userAgent=LINKKF_UA,headers={}}={}){
  const response=await fetch(url,{signal:AbortSignal.timeout(20000),headers:{...headers,'User-Agent':userAgent,Referer:referer||new URL(url).origin+'/'}});
  if(!response.ok)throw new Error(`자막 다운로드 HTTP ${response.status}`);
  const data=Buffer.from(await response.arrayBuffer());if(!data.length||data.length>=200*1024*1024)throw new Error('자막 파일 크기가 올바르지 않습니다.');
  // Decoded by its own encoding (UTF-16, CP949) before it is written as UTF-8: read as UTF-8, such a file was saved as
  // replacement characters, which nothing could read back.
  const text=decodeSubtitle(data).text.replace(/^﻿/,''),head=text.trimStart().slice(0,200).toLowerCase();
  if(head.startsWith('<!doctype html')||head.startsWith('<html')||head.startsWith('<head'))throw new Error('자막 대신 HTML 응답을 받았습니다.');
  const ext=/^webvtt/i.test(text.trimStart())?'.vtt':/\[script info\]/i.test(text)?'.ass':/^\s*\d+\s*$/m.test(text)&&text.includes(' --> ')?'.srt':'.vtt';
  const dir=path.join(app.getPath('userData'),'subtitles','provider');fs.mkdirSync(dir,{recursive:true});
  let file=path.join(dir,`subtitle_${Date.now()}_${Math.random().toString(36).slice(2,8)}${ext}`);fs.writeFileSync(file,text,'utf8');
  return file;
}

// Android gives the player WebView 30 s (Re:Anime) or 15 s (Linkkf) to expose the stream.
// options: partition (a session of its own, so several pages can be resolved at once without swapping each other's
// request hooks), waitSubtitle (Linkkf pages carry a Korean subtitle requested after the video), signal (stops it).
// A session has one request hook; a second one replaces the first. Player pages open side by side in one session
// (Re:Anime's servers, each in the session that keeps FlixCloud's cookies), so the session's hook hands each request
// to the page it came from.
// An ad's video: a known ad network, or "ad"/"ads"/"adserver" as a word of its host or path. The query is not looked at:
// a stream's random token often holds the letters "ad" (…?token=a87cad42…), which threw away Animenosub's real stream
// about one time in four and left the episode waiting for its 15 s limit, then the next kind of server.
function isAdMedia(url){
  let where=String(url);try{const parsed=new URL(url);where=parsed.hostname+parsed.pathname}catch{}
  return /runative|magsrv|juneworewyjyna|pxltag/i.test(String(url))||/(?:^|[./_-])ad(?:s|server|vert\w*)?(?=[./_-]|$)/i.test(where);
}
const resolverHooks=new Map();
function hookResolver(ses,webContentsId,handler){
  let handlers=resolverHooks.get(ses);
  if(!handlers){
    handlers=new Map();resolverHooks.set(ses,handlers);
    ses.webRequest.onBeforeSendHeaders({urls:['*://*/*']},(details,callback)=>{const own=handlers.get(details.webContentsId);if(own)own(details,callback);else callback({requestHeaders:details.requestHeaders})});
  }
  handlers.set(webContentsId,handler);
  return ()=>{handlers.delete(webContentsId);if(!handlers.size&&resolverHooks.get(ses)===handlers){resolverHooks.delete(ses);ses.webRequest.onBeforeSendHeaders(null)}};
}
// The FlixCloud player's frame (an iframe of the resolver's page, see resolveStreamPage), null until it is there.
function flixFrame(resolver){
  if(resolver.isDestroyed())return null;
  try{return resolver.webContents.mainFrame.framesInSubtree.find(frame=>/^https:\/\/(?:[\w-]+\.)?flixcloud\.cc\//i.test(frame.url||''))||null}catch{return null}
}
// The decryption key the player sets (window.__pk), '' while it has not.
async function flixKey(resolver){
  const frame=flixFrame(resolver);
  return frame?String(await frame.executeJavaScript(`window.__pk||''`,true).catch(()=>'')||''):'';
}
async function resolveStreamPage(targetUrl, referer = '', timeoutMs = 30000, { partition: ownPartition = '', waitSubtitle = true, signal = null } = {}) {
  const isFlixCloud=/flixcloud\.cc/i.test(targetUrl);
  const partition=ownPartition||(isFlixCloud?'persist:lilac-android-webview-v2':'persist:lilac-provider');
  const browserUa=isFlixCloud?ANDROID_WEBVIEW_UA:LINKKF_UA;
  const resolver=new BrowserWindow({show:false,width:960,height:640,webPreferences:{partition,contextIsolation:true,nodeIntegration:false,sandbox:true,autoplayPolicy:'no-user-gesture-required',backgroundThrottling:false}});
  resolver.webContents.setUserAgent(browserUa);
  const ses=resolver.webContents.session;let stream=null,subtitle=null,lastHeaders={},flixPk='',flixVideo='',flixAudio='';const streams=new Map();
  const unhook=hookResolver(ses,resolver.webContents.id,(details,callback)=>{const lower=details.url.toLowerCase(),headers=details.requestHeaders||{};if(isFlixCloud){headers['User-Agent']=ANDROID_WEBVIEW_UA;headers['sec-ch-ua']='"Chromium";v="131", "Not_A Brand";v="24"';headers['sec-ch-ua-mobile']='?1';headers['sec-ch-ua-platform']='"Android"';headers['Accept-Language']='en-US,en;q=0.9,ko;q=0.7'}const adMedia=isAdMedia(details.url),media=lower.includes('.m3u8')||/\.(mp4|webm)(?:\?|$)/i.test(lower);if(media&&!adMedia){streams.set(details.url,{...headers});if(!stream){stream=details.url;lastHeaders={...headers}}}if(!isFlixCloud&&lower.includes('.vtt')&&!/thumbnail/i.test(lower))subtitle ||= details.url;callback({requestHeaders:headers});});
  const stop=()=>{if(!resolver.isDestroyed())resolver.destroy()};signal?.addEventListener('abort',stop);
  try {
    // The address is looked for while the page loads: a player page can keep loading ads for half a minute after the
    // video request this waits for. The time limit covers the load too, so a host that does not answer is left in time.
    let blockChecked=false;
    // A FlixCloud player is an embed: since November 2026 it answers a page opened on its own (a top-level document)
    // with "404: File not found", and plays only inside a frame. It is opened as RE:Anime opens it, in an iframe of a
    // page on the referring site's address (the data page's base URL), so it is asked with that site as its referrer.
    if(isFlixCloud){
      const embedder=new URL(referer||`${REANIME_WEB}/`).origin+'/',src=targetUrl.replace(/&/g,'&amp;').replace(/"/g,'&quot;');
      const page=`<!doctype html><html><head><meta name="referrer" content="origin"><style>html,body{margin:0;height:100%;background:#000}iframe{border:0;width:100%;height:100%}</style></head><body><iframe src="${src}" allow="autoplay; fullscreen; encrypted-media" allowfullscreen></iframe></body></html>`;
      resolver.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(page)}`,{baseURLForDataURL:embedder,userAgent:browserUa}).catch(()=>{});
    }else resolver.loadURL(targetUrl,{httpReferrer:referer||new URL(targetUrl).origin+'/',userAgent:browserUa}).catch(()=>{});
    const streamDeadline=Date.now()+timeoutMs;
    while(!stream&&!resolver.isDestroyed()&&Date.now()<streamDeadline){
      const player=isFlixCloud&&!blockChecked?flixFrame(resolver):null;
      if(player){
        // Looked at once the player's document has loaded: a block page, or the file gone (the next server is tried).
        const state=await player.executeJavaScript(`(()=>{const text=(document.title+' '+(document.body?.innerText||'')).toLowerCase();return {ready:document.readyState==='complete',blocked:text.includes('you have been blocked'),missing:/404|file could not be found|file not found/.test(document.title.toLowerCase())||text.includes('this file could not be found')}})()`,true).catch(()=>null);
        if(state?.ready){
          blockChecked=true;
          if(state.blocked)throw new Error('FlixCloud가 이 앱 세션을 차단했습니다. 다른 영상 서버로 전환합니다.');
          if(state.missing)throw new Error('FlixCloud에서 이 영상을 찾지 못했습니다. 다른 영상 서버로 전환합니다.');
        }
      }
      // Every frame, the page's own included: a player on the page itself (vidmoly) or two iframes down (Moon:
      // bysesayeveum → n1mwq.org) waits for a click, and .frames lists only the page's direct iframes. The script is a
      // template string: its regex backslashes are doubled (single ones left "(?:?|$)", and the script never parsed).
      for(const frame of resolver.webContents.mainFrame.framesInSubtree){
        frame.executeJavaScript(`(()=>{document.querySelectorAll('video').forEach(v=>{v.muted=true;v.play().catch(()=>{})});const els=[...document.querySelectorAll('button,[role=button],.play,.vjs-big-play-button,.jw-display-icon-container,.jw-icon-display,.jwplayer')];const play=els.find(e=>/play|재생|watch|jw-display|jw-icon-display/i.test((e.innerText||e.getAttribute('aria-label')||e.className||'')));if(play&&!play.dataset.lilacClicked){play.dataset.lilacClicked='1';play.click()}let jw=[];try{const api=window.jwplayer?.();const item=api?.getPlaylistItem?.();jw=[item?.file,...(item?.sources||[]).map(x=>x.file)].filter(Boolean);api?.play?.()}catch{}const resources=performance.getEntriesByType('resource').map(e=>e.name);return {urls:[...jw,...resources].filter(u=>/\\.(m3u8|mp4|webm)(?:\\?|$)/i.test(u)&&!/runative|magsrv|juneworewyjyna|pxltag/i.test(u)),pk:window.__pk||''}})()`,true).then(result=>{if(Array.isArray(result?.urls)){const preferred=result.urls[0];if(preferred&&!stream)stream=preferred}if(result?.pk)flixPk=result.pk}).catch(()=>{});
      }
      await new Promise(resolve=>setTimeout(resolve,350));
    }
    if(isFlixCloud&&stream&&!resolver.isDestroyed()){
      // Done as soon as the playlists (a master, or video and audio) and the key are there; a page that offers
      // something else is taken once its list of addresses has stopped growing for 1.5 s.
      // The page is asked through its main frame: webContents.executeJavaScript waits until the page stops loading, and a
      // FlixCloud page keeps loading ads for half a minute after its playlists and key are there (RE:Anime took 30 s).
      const has=pattern=>[...streams.keys()].some(url=>pattern.test(new URL(url).pathname));
      const complete=()=>has(/master/i)||(has(/\/video(?:\/|\.|$)/i)&&has(/\/audio(?:\/|\.|$)/i));
      const readyDeadline=Date.now()+10000;let previousSize=-1,stableSince=Date.now();
      while(!resolver.isDestroyed()&&Date.now()<readyDeadline){
        if(!flixPk)flixPk=await flixKey(resolver);
        if(streams.size!==previousSize){previousSize=streams.size;stableSince=Date.now()}
        if(flixPk&&(complete()||Date.now()-stableSince>=1500))break;
        await new Promise(resolve=>setTimeout(resolve,150));
      }
      const urls=[...streams.keys()];
      flixVideo=urls.find(url=>/\/video(?:\/|\.|$)/i.test(new URL(url).pathname))||'';
      flixAudio=urls.find(url=>/\/audio(?:\/|\.|$)/i.test(new URL(url).pathname))||'';
      const selected=urls.find(url=>{const p=new URL(url).pathname.toLowerCase();return p.endsWith('master.m3u8')||p.includes('/master')})
        ||flixVideo
        ||urls.find(url=>{const p=new URL(url).pathname.toLowerCase();return !p.includes('/audio/')&&!p.endsWith('/audio.m3u8')})
        ||urls.find(url=>!new URL(url).pathname.toLowerCase().endsWith('/audio.m3u8'))
        ||urls[0];
      if(selected){stream=selected;lastHeaders=streams.get(selected)||lastHeaders}
    }
    let subtitleTracks=[];
    if(isFlixCloud&&!resolver.isDestroyed()){
      // FlixCloud embeds the complete track list in the player HTML. Report every track so the
      // player can offer a choice, and only auto-select Korean (Android v0.3.9).
      const html=await (flixFrame(resolver)||resolver.webContents.mainFrame).executeJavaScript(`document.documentElement.innerHTML||''`,true).catch(()=>'');
      subtitleTracks=parseFlixSubtitleTracks(html);
      subtitle=subtitleTracks.find(isKoreanTrack)?.url||null;
    }
    if(stream&&!subtitle&&!isFlixCloud&&waitSubtitle){const subtitleDeadline=Date.now()+2500;while(Date.now()<subtitleDeadline&&!subtitle)await new Promise(resolve=>setTimeout(resolve,200));}
    if(!stream)throw new Error(resolver.isDestroyed()?'플레이어 창이 닫혀 스트림 탐색을 중단했습니다.':'영상 주소를 찾지 못했습니다 (응답 시간 초과).');
    // The key appears with the player; a page that never sets it is given up instead of waiting forever.
    if(isFlixCloud){const keyDeadline=Date.now()+15000;while(!flixPk&&!resolver.isDestroyed()&&Date.now()<keyDeadline){flixPk=await flixKey(resolver);if(!flixPk)await new Promise(resolve=>setTimeout(resolve,250))}if(!flixPk)throw new Error(resolver.isDestroyed()?'플레이어 창이 닫혀 복호화 키 탐색을 중단했습니다.':'FlixCloud 복호화 키를 찾지 못했습니다.');const headers={...lastHeaders,Referer:targetUrl,'User-Agent':ANDROID_WEBVIEW_UA};stream=flixVideo&&flixAudio?await createFlixAvProxyUrl(flixVideo,flixAudio,flixPk,headers):await createFlixProxyUrl(stream,flixPk,headers);}
    let subtitleUrl=subtitle,subtitlePath=null,subtitleAss=null;if(subtitle){try{const saved=subtitleResult(await saveRemoteSubtitle(subtitle,{referer:targetUrl,userAgent:browserUa,headers:lastHeaders}));subtitleUrl=saved.url;subtitlePath=saved.path;subtitleAss=saved.assUrl?{url:saved.assUrl,path:saved.assPath}:null}catch{/* Community subtitle fallback remains available. */}}
    resolvedStreamHeaders.set(new URL(stream).host,{...lastHeaders,Referer:targetUrl});return {url:stream,subtitleUrl,subtitlePath,subtitleAss,subtitleTracks,headers:lastHeaders,referer:targetUrl};
  } finally {signal?.removeEventListener('abort',stop);unhook();if(!resolver.isDestroyed())resolver.destroy();}
}

function simpleTitle(value=''){return value.toLowerCase().normalize('NFKC').replace(/\[[^\]]*]|\([^)]*\)/g,' ').replace(/\b(?:subtitle|sub)\b|(?:한글|한국어)?\s*자막/gi,' ').replace(/[^a-z0-9가-힣]+/g,' ').trim()}
function titleKey(value=''){const clean=simpleTitle(value),hangul=(clean.match(/[가-힣]+/g)||[]).join('');return hangul.length>=2?hangul:clean.replace(/\s+/g,'')}
// Words such as "청춘 돼지는 ○○의 꿈을 꾸지 않는다" are shared across a whole franchise, so word overlap only
// counts when one title's words all appear in the other; words missing on both sides mean another work.
function titleScore(target,candidate){const keyA=titleKey(target),keyB=titleKey(candidate);if(!keyA||!keyB)return 0;if(keyA===keyB)return 1;if(keyA.includes(keyB)||keyB.includes(keyA))return Math.min(keyA.length,keyB.length)/Math.max(keyA.length,keyB.length);const a=[...new Set(simpleTitle(target).split(' ').filter(Boolean))],b=[...new Set(simpleTitle(candidate).split(' ').filter(Boolean))];if(!a.length||!b.length)return 0;const found=(x,list)=>list.some(y=>Math.min(x.length,y.length)>=2&&(y.includes(x)||x.includes(y)));const missingA=a.filter(x=>x.length>=2&&!found(x,b)),missingB=b.filter(y=>y.length>=2&&!found(y,a));if(missingA.length&&missingB.length)return 0;return Math.min((a.length-missingA.length)/a.length,(b.length-missingB.length)/b.length)}
// Same as Android KairanSubtitleService/GoogleDriveDownloader: 15 s to connect, 60 s without data. The file's own
// name, when the response gives one (Content-Disposition), comes back as buffer.fileName: Tistory's attachment
// URLs end in a generic "tfile.smi".
async function downloadBuffer(url,referer){
  const controller=new AbortController();let timer=setTimeout(()=>controller.abort(),15000);
  // A header holds ASCII only: a Korean post address ("/entry/작품-3화") is sent percent-encoded.
  let sentReferer=referer||url;try{sentReferer=new URL(sentReferer).href}catch{}
  try{
    const response=await fetch(url,{signal:controller.signal,headers:{'User-Agent':LINKKF_UA,Referer:sentReferer}});if(!response.ok)throw new Error(`자막 다운로드 HTTP ${response.status}`);
    const chunks=[];const reader=response.body.getReader();
    for(;;){clearTimeout(timer);timer=setTimeout(()=>controller.abort(),60000);const {done,value}=await reader.read();if(done)break;chunks.push(value)}
    const buffer=Buffer.concat(chunks),disposition=response.headers.get('content-disposition')||'';
    const encoded=disposition.match(/filename\*\s*=\s*(?:UTF-8|utf-8)''([^;]+)/)?.[1],plain=disposition.match(/filename\s*=\s*"?([^";]+)"?/)?.[1];
    try{buffer.fileName=encoded?decodeURIComponent(encoded):plain?Buffer.from(plain,'latin1').toString('utf8'):''}catch{buffer.fileName=plain||''}
    return buffer;
  }catch(error){if(error.name==='AbortError')throw new Error('자막 다운로드 시간이 초과되었습니다.');throw error}finally{clearTimeout(timer)}
}
function driveId(url){return url.match(/\/file\/d\/([^/?]+)/)?.[1]||url.match(/[?&]id=([^&]+)/)?.[1]||null}
function findExecutable(name){const suffix=process.platform==='win32'?'.exe':'';const candidates=(process.env.PATH||'').split(path.delimiter).map(dir=>path.join(dir,`${name}${suffix}`));if(process.platform==='win32'){candidates.push(path.join(process.env.LOCALAPPDATA||'','Programs','mpv','mpv.exe'),path.join(process.env.PROGRAMFILES||'','mpv','mpv.exe'),path.join(app.getAppPath(),'bin','mpv.exe'))}if(process.platform==='darwin'){/* An app opened from Finder does not get the shell's PATH (Homebrew). */candidates.push(`/opt/homebrew/bin/${name}`,`/usr/local/bin/${name}`,`/Applications/${name}.app/Contents/MacOS/${name}`)}if(process.platform==='linux'){/* A desktop launcher's PATH can be short; snap's is often left out. */candidates.push(`/usr/bin/${name}`,`/usr/local/bin/${name}`,`/snap/bin/${name}`)}return candidates.find(file=>file&&fs.existsSync(file))||null}
// Reads the English family name (name ID 1) from a TTF/OTF, or the first font of a TTC.
function fontFamilyName(data){
  let offset=0;if(data.toString('latin1',0,4)==='ttcf')offset=data.readUInt32BE(12);
  const tables=data.readUInt16BE(offset+4);let nameTable=-1;
  for(let i=0;i<tables;i++){const record=offset+12+i*16;if(data.toString('latin1',record,record+4)==='name'){nameTable=data.readUInt32BE(record+8);break}}
  if(nameTable<0)return '';
  const count=data.readUInt16BE(nameTable+2),strings=nameTable+data.readUInt16BE(nameTable+4);let fallback='';
  for(let i=0;i<count;i++){
    const record=nameTable+6+i*12,platform=data.readUInt16BE(record),language=data.readUInt16BE(record+4),nameId=data.readUInt16BE(record+6),length=data.readUInt16BE(record+8),start=strings+data.readUInt16BE(record+10);
    if(nameId!==1)continue;
    const raw=data.subarray(start,start+length),text=platform===3||platform===0?Buffer.from(raw).swap16().toString('utf16le'):raw.toString('latin1');
    if(platform===3&&language===0x409)return text.trim();fallback ||= text.trim();
  }
  return fallback;
}
// Korean SRT/SMI/ASS files are often CP949 or UTF-16 rather than UTF-8.
function readSubtitleText(file){return decodeSubtitle(fs.readFileSync(file)).text}
// utf8: the bytes were UTF-8 already.
function decodeSubtitle(data){
  if(data[0]===0xff&&data[1]===0xfe)return {text:new TextDecoder('utf-16le').decode(data.subarray(2)),utf8:false};
  if(data[0]===0xfe&&data[1]===0xff)return {text:new TextDecoder('utf-16be').decode(data.subarray(2)),utf8:false};
  try{return {text:new TextDecoder('utf-8',{fatal:true}).decode(data).replace(/^\uFEFF/,''),utf8:true}}catch{return {text:new TextDecoder('euc-kr').decode(data),utf8:false}}
}
// Plain text as a VTT cue (as the translator writes one). VTT drops whatever would end or open something there: a blank
// line ends the cue (two breaks in a row, a break before a line break of the file), a "-->" line starts another, and
// a "<" opens a tag that swallows the rest ("<3 사랑해", "a < b"). Empty lines are left out and the rest escaped.
function vttCueText(text){return String(text).split(/\r?\n|\r/).map(line=>line.trim()).filter(Boolean).join('\n').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/--&gt;/g,'→')}
// Android prepareSmiAsVttFile: each <SYNC Start=ms> cue lasts until the next SYNC (or 5 s for the last one).
// SAMI is HTML: <br> breaks a line, the file's own line breaks are spaces ("첫 줄<br>⏎둘째 줄" is two lines, not three),
// and its character references are read (&lt; is a "<" of the text, &#12354; a character).
function smiToVtt(file){
  const source=readSubtitleText(file),syncs=[...source.matchAll(/<sync\s+start\s*=\s*["']?(\d+)["']?[^>]*>([\s\S]*?)(?=<sync\s+start\s*=|$)/gi)];
  const char=code=>{try{return String.fromCodePoint(code)}catch{return ''}};
  const clean=raw=>vttCueText(raw.replace(/\s*[\r\n]+\s*/g,' ').replace(/<br\s*\/?>/gi,'\n').replace(/<\/p\s*>/gi,'\n').replace(/<[^>]+>/g,'').replace(/&nbsp;/gi,' ').replace(/&lt;/gi,'<').replace(/&gt;/gi,'>').replace(/&quot;/gi,'"').replace(/&apos;/gi,"'")
    .replace(/&#x([0-9a-f]+);/gi,(_,hex)=>char(parseInt(hex,16))).replace(/&#(\d+);/g,(_,dec)=>char(Number(dec))).replace(/&amp;/gi,'&'));
  const clock=ms=>{const h=Math.floor(ms/3600000),m=Math.floor(ms/60000)%60,sec=Math.floor(ms/1000)%60;return `${String(h).padStart(2,'0')}:${String(m).padStart(2,'0')}:${String(sec).padStart(2,'0')}.${String(ms%1000).padStart(3,'0')}`};
  const cues=syncs.map((match,index)=>{const start=Number(match[1]),end=syncs[index+1]?Number(syncs[index+1][1]):start+5000,text=clean(match[2]);return end>start&&text?`${index+1}\n${clock(start)} --> ${clock(end)}\n${text}`:null}).filter(Boolean);
  const out=file.replace(/\.(smi|sami)$/i,'.vtt');fs.writeFileSync(out,`WEBVTT\n\n${cues.join('\n\n')}\n`,'utf8');return out;
}
// An SRT made from SMI keeps its <br>s, which VTT does not know (the lines would run together): each becomes a line
// break, taking the file's own line break beside it along so no blank line cuts the cue short. Its tags (<i>, <font>)
// stay, but a "<" that opens none and a "-->" in the text are escaped (see vttCueText).
function srtToVtt(file){
  const timing=/^\s*[\d:.,]+\s*-->\s*[\d:.,]+/;
  const text=readSubtitleText(file).replace(/(\d{2}:\d{2}:\d{2}),(\d{3})/g,'$1.$2').replace(/(?:\r?\n)?(?:[ \t]*<br\s*\/?>[ \t]*)+(?:\r?\n)?/gi,'\n')
    .split('\n').map(line=>timing.test(line)?line:line.replace(/<(?!\/?[a-z][^<>]*>)/gi,'&lt;').replace(/-->/g,'→')).join('\n');
  const out=file.replace(/\.srt$/i,'.vtt');fs.writeFileSync(out,`WEBVTT\n\n${text}`,'utf8');return out}
// A VTT converted from the SMI / SRT / ASS file beside it (same name), made again with the converters above.
function reconvertSubtitle(vtt){
  if(!/\.vtt$/i.test(vtt))return false;
  for(const [ext,convert] of [['.smi',smiToVtt],['.sami',smiToVtt],['.srt',srtToVtt],['.ass',assToVtt],['.ssa',assToVtt]]){const original=vtt.replace(/\.vtt$/i,ext);if(fs.existsSync(original)){convert(original);return true}}
  return false;
}
// An ASS file of the app's own (under userData) is kept as UTF-8: libass (JASSUB), the sync and the translation read it
// as such, and one saved as UTF-16 or CP949 (Aegisub's "Unicode", older Korean fansubs) gave an empty VTT and broken lines.
function assText(file){
  const {text,utf8}=decodeSubtitle(fs.readFileSync(file));
  try{if(!utf8&&path.resolve(file).startsWith(path.resolve(app.getPath('userData'))+path.sep))fs.writeFileSync(file,text,'utf8')}catch{/* read as it is */}
  return text;
}
function assToVtt(file){const lines=assText(file).replace(/^\uFEFF/,'').split(/\r?\n/);let inEvents=false,fields=[];const cues=[];const stamp=value=>{const match=String(value).trim().match(/(\d+):(\d{2}):(\d{2})[.](\d{1,3})/);if(!match)return null;return `${String(match[1]).padStart(2,'0')}:${match[2]}:${match[3]}.${match[4].padEnd(3,'0').slice(0,3)}`};for(const line of lines){if(/^\[Events]/i.test(line)){inEvents=true;continue}if(/^\[/.test(line)){inEvents=false;continue}if(!inEvents)continue;if(/^Format:/i.test(line)){fields=line.slice(line.indexOf(':')+1).split(',').map(x=>x.trim().toLowerCase());continue}if(!/^Dialogue:/i.test(line)||!fields.length)continue;const raw=line.slice(line.indexOf(':')+1),parts=raw.split(','),values=parts.slice(0,fields.length-1);values.push(parts.slice(fields.length-1).join(','));const row=Object.fromEntries(fields.map((field,index)=>[field,values[index]||'']));const start=stamp(row.start),end=stamp(row.end);if(!start||!end)continue;const text=vttCueText((row.text||'').replace(/\{[^}]*\\p[1-9][^}]*\}[^{]*/g,'').replace(/\{[^}]*}/g,'').replace(/\\[Nn]/g,'\n').replace(/\\h/g,' '));if(text)cues.push(`${start} --> ${end}\n${text}`)}const out=file.replace(/\.(ass|ssa)$/i,'.vtt');fs.writeFileSync(out,`WEBVTT\n\n${cues.join('\n\n')}\n`,'utf8');return out}
// Local audio analysis over downloaded episodes only (Android LinkkfChapterService.detectSkipSegmentsOffline).
// Results are cached per title and episode.
async function analyzeOfflineOpEd({title,episode,currentUrl,duration,candidates,status=()=>{}}){
  const cacheFile=path.join(app.getPath('userData'),'oped-fingerprint-cache.json'),key=`v6-offline:${simpleTitle(title)}:${Number(episode)||1}`;let cache={};try{cache=JSON.parse(fs.readFileSync(cacheFile,'utf8'))}catch{}if(Array.isArray(cache[key])&&cache[key].length)return cache[key];
  const segments=await detectOpEd({currentUrl,duration:Number(duration),currentHeaders:{},candidates,resolveEpisode:candidate=>Promise.resolve({url:candidate.localUrl,headers:{}}),status});
  if(segments.length){cache[key]=segments;writeCacheFile(cacheFile,JSON.stringify(cache))}
  return segments;
}
// Korean titles for Re:ANIME entries (Kairan/Csora posts are Korean): TMDB's ko-KR names with the user's
// TMDB API key (설정 > 한국어 제목 검색), then AniList and Wikidata. Seasons are read from the original title,
// so the series name is enough.
const koreanTitleCache=new Map();
function koreanTitleCacheFile(){return path.join(app.getPath('userData'),'korean-title-cache.json')}
function readKoreanTitleCache(){try{return JSON.parse(fs.readFileSync(koreanTitleCacheFile(),'utf8'))||{}}catch{return {}}}
function tmdbSettingsFile(){return path.join(app.getPath('userData'),'tmdb.json')}
function tmdbKey(){try{return String(JSON.parse(fs.readFileSync(tmdbSettingsFile(),'utf8')).key||'').trim()}catch{return ''}}
const tmdbRequest=createTmdbClient();
// background: a catalog index lookup, which gives way to the requests made for the screen (see createTmdbClient).
async function tmdbFetch(pathname,params={},{key=tmdbKey(),background=false}={}){
  return tmdbRequest(pathname,params,key,{background});
}
// TMDB keeps seasons inside one series, so season words are dropped; a subtitle after ":" is dropped on a
// second try ("Ascendance of a Bookworm: Adopted Daughter of an Archduke" is listed as the series).
// TMDB keeps a franchise's seasons in one series, so its alternative titles can name another season
// ("청춘 돼지는 산타클로스의…" under "청춘 돼지는 바니걸 선배의…"). Such a title shares several words with the
// main name but each has words the other lacks; a genuinely different name ("봇치 더 록!" for
// "외톨이 THE ROCK!") shares none.
function siblingTitle(main,other){
  if(!main||!other)return false;
  const words=value=>[...new Set(simpleTitle(value).split(' ').filter(word=>word.length>=2))],a=words(main),b=words(other);
  const found=(word,list)=>list.some(item=>item.includes(word)||word.includes(item));
  const shared=a.filter(word=>found(word,b)).length;
  return shared>=2&&a.some(word=>!found(word,b))&&b.some(word=>!found(word,a));
}
// TMDB lists later seasons with their own names ("Rascal Does Not Dream of Santa Claus" is season 2 of
// "…Bunny Girl Senpai"). When the English title matches a named season, that season's Korean name is used;
// a ko-KR name that is only a subtitle ("시즌 2: 영주의 양녀") is appended to the series name. Seasons named
// just "Season N" are left to the series name and the season number in the English title.
async function tmdbSeasonTitle(id,original,options={}){
  // The ko-KR entry is only asked for when the title names one of the seasons.
  const en=await tmdbFetch(`/tv/${id}`,{language:'en-US'},options);
  const key=titleCompareKey(original);
  // Season 1 is often named after the series, which every later title also contains: take the longest match.
  const season=(en.seasons||[]).filter(item=>!/^(?:season\s*\d+|specials)$/i.test(item.name||'')&&titleCompareKey(item.name).length>=6&&key.includes(titleCompareKey(item.name))).sort((a,b)=>titleCompareKey(b.name).length-titleCompareKey(a.name).length)[0];
  if(!season)return '';
  const ko=await tmdbFetch(`/tv/${id}`,{language:'ko-KR'},options);
  const name=String((ko.seasons||[]).find(item=>item.season_number===season?.season_number)?.name||'').replace(/^시즌\s*\d+\s*[:：]?\s*/,'').trim();
  if(!/[가-힣]{2}/.test(name))return '';
  const series=String(ko.name||'').trim(),firstWord=simpleTitle(series).split(' ')[0]||'';
  return firstWord&&simpleTitle(name).includes(firstWord)?name:`${series.replace(/\s*[~〜～][^~〜～]*[~〜～]\s*/g,' ').trim()} ${name}`;
}
// What TMDB is searched for, from a work's names: season words, and OVA / special marks and symbols ("Kamisama Kiss◎
// OVA"), are not in TMDB's series names; the part before a subtitle is tried second.
function tmdbQueries(titles){
  const queries=[];
  for(const title of titles){
    const base=String(title||'').replace(/…/g,'...').replace(/[◎○●☆★]+/g,' ').replace(/\s*(?:OVA|OAD|ONA|specials?|recap)\s*\d*\s*$/i,'').replace(/\s*(?:season\s*\d+|\d+(?:st|nd|rd|th)\s*season|part\s*\d+|第?\d+期|シーズン\s*\d+)\s*$/i,'').replace(/[:：]\s*$/,'').trim();
    for(const query of [base,base.split(/\s*[:：]\s+|\s+-\s+/)[0]])if(query&&!/[가-힣]/.test(query)&&!queries.includes(query))queries.push(query);
  }
  return queries;
}
// The work a TMDB search means, with its ko-KR entry: the same search in English and Korean, the English names picking
// the work (TMDB can rank a spin-off such as "Attack on Titan: Junior High" first). An animation named exactly like the
// query, otherwise TMDB's own ranking with Japanese works first: "Grand Blue" is listed as "Grand Blue Dreaming", and a
// prefix match would pick the unrelated "Grand Blues!".
async function tmdbPick(query,kind,options={}){
  const [enRoot,koRoot]=await Promise.all([tmdbFetch(`/search/${kind}`,{query,language:'en-US',include_adult:'false'},options),tmdbFetch(`/search/${kind}`,{query,language:'ko-KR',include_adult:'false'},options)]);
  const japanese=item=>Number(item.origin_country?.includes?.('JP')||item.original_language==='ja');
  const animation=(enRoot?.results||[]).filter(item=>(item.genre_ids||[]).includes(16)),wantedKey=titleCompareKey(query),nameKey=item=>titleCompareKey(item.name||item.title||'');
  const pick=animation.find(item=>nameKey(item)===wantedKey)||animation.slice().sort((a,b)=>japanese(b)-japanese(a))[0];
  return pick?(koRoot?.results||[]).find(item=>item.id===pick.id)||pick:null;
}
async function tmdbKoreanTitles(titles,{light=false,background=false}={}){
  const options={background};
  const found=[];
  for(const query of tmdbQueries(titles)){
    for(const kind of ['tv','movie']){
      const pick=await tmdbPick(query,kind,options),results=pick?[pick]:[];
      // Everything after the first title must not name another season of the same franchise.
      const add=name=>{name=String(name||'').trim();if(/[가-힣]{2}/.test(name)&&!found.includes(name)&&!siblingTitle(found[0],name))found.push(name)};
      if(kind==='tv'&&results[0])add(await tmdbSeasonTitle(results[0].id,titles[0],options).catch(()=>''));
      if(results[0]&&/[가-힣]/.test(results[0].name||results[0].title||''))add(results[0].name||results[0].title);
      // Fan subtitle blogs often use a different Korean title than the official one
      // ("봇치 더 록!" rather than "외톨이 THE ROCK!"); TMDB lists those as Korean alternative titles.
      if(results[0]&&!light){const alt=await tmdbFetch(`/${kind}/${results[0].id}/alternative_titles`,{},options).catch(()=>null);for(const item of [...(alt?.results||[]),...(alt?.titles||[])])if(item.iso_3166_1==='KR')add(item.title)}
      if(found.length)return found;
    }
  }
  return found;
}
// A work's story in Korean from TMDB (with the key from 설정 > 한국어 제목 검색), for the sources that give it in English:
// the work is found as for its Korean name; a later season (named in TMDB like "Rascal Does Not Dream of Santa Claus",
// or numbered in the title) gets that season's overview when TMDB has one in Korean, otherwise the series'. '' without
// a key or a Korean overview, so the source's own text stays. Kept on disk for a month (a miss for a week).
let tmdbOverviewDisk=null;
const tmdbOverviewFile=()=>path.join(app.getPath('userData'),'tmdb-overview-cache.json');
async function tmdbOverview(anime={}){
  if(!tmdbKey())return '';
  const key=`${anime.provider||'jikan'}:${anime.id??anime.mal_id}`;
  tmdbOverviewDisk||=(()=>{try{return JSON.parse(fs.readFileSync(tmdbOverviewFile(),'utf8'))||{}}catch{return {}}})();
  const cached=tmdbOverviewDisk[key];if(cached&&Date.now()-cached.time<(cached.text?30:7)*86400000)return cached.text;
  // A film is looked for among films first; a work found without a Korean overview gives way to the next match.
  const title=String(anime.title_english||anime.title||'').trim(),kinds=/movie|film|극장/i.test(String(anime.type||''))?['movie','tv']:['tv','movie'];let text='';
  find:for(const query of tmdbQueries([anime.title_english,anime.title,anime.romaji,anime.title_japanese])){
    for(const kind of kinds){
      const pick=await tmdbPick(query,kind).catch(()=>null);if(!pick)continue;
      const [ko,en]=await Promise.all([tmdbFetch(`/${kind}/${pick.id}`,{language:'ko-KR'}),kind==='tv'?tmdbFetch(`/tv/${pick.id}`,{language:'en-US'}).catch(()=>null):null]);
      text=String(ko?.overview||'').trim();
      if(kind==='tv'){
        const titleKey=titleCompareKey(title),named=(en?.seasons||[]).filter(item=>!/^(?:season\s*\d+|specials)$/i.test(item.name||'')&&titleCompareKey(item.name).length>=6&&titleKey.includes(titleCompareKey(item.name))).sort((a,b)=>titleCompareKey(b.name).length-titleCompareKey(a.name).length)[0];
        const number=named?.season_number||titleSeason(anime.title||title);
        if(number>1){const season=await tmdbFetch(`/tv/${pick.id}/season/${number}`,{language:'ko-KR'}).catch(()=>null);if(hasHangul(season?.overview))text=String(season.overview).trim()}
      }
      if(hasHangul(text))break find;
    }
  }
  if(!hasHangul(text))text='';
  tmdbOverviewDisk[key]={text,time:Date.now()};writeCacheFile(tmdbOverviewFile(),JSON.stringify(tmdbOverviewDisk))
  return text;
}
// Artwork for the detail page: a wide picture for its header and the work's Korean title logo. TMDB (with the key from
// 설정 > 한국어 제목 검색) gives both: a backdrop without text, and logos marked Korean ("ko"; no other language's
// logo is used, the title then stays text). Without a key or a TMDB backdrop, AniList's banner. Found like the Korean
// overview, and kept on disk for a month (a miss for a week).
// logos: up to three, each with how light its lettering is (0 black … 1 white), so the page can take the one that
// stands out on its theme (TMDB often has a dark and a white version of the same logo).
let artworkDisk=null;
const artworkFile=()=>path.join(app.getPath('userData'),'artwork-cache.json');
const TMDB_IMAGE='https://image.tmdb.org/t/p';
async function animeArtwork(anime={}){
  // A list card of 애니24 / 링크애니 has only the Korean title; its detail page also the original one and the AniList id,
  // which find more: the two are kept apart, so a card's miss does not stand for the detail page.
  const key=`${anime.provider||'jikan'}:${anime.id??anime.mal_id}:${tmdbKey()?'tmdb':'free'}${anime.title_japanese?':ja':''}${anime.anilistId?':al':''}`;
  artworkDisk||=(()=>{try{return JSON.parse(fs.readFileSync(artworkFile(),'utf8'))||{}}catch{return {}}})();
  const cached=artworkDisk[key];if(cached&&Array.isArray(cached.logos)&&Date.now()-cached.time<(cached.banner||cached.logos.length?30:7)*86400000)return {banner:cached.banner||'',logos:cached.logos};
  let banner='',logos=[];
  if(tmdbKey()){
    // The English and original titles first, then a Korean one (애니24, 링크애니 give only that on their lists, and
    // TMDB finds most works by their Korean name too).
    const titles=[anime.title_english,anime.title,anime.romaji,anime.title_japanese],queries=[...new Set([...tmdbQueries(titles),...koreanTmdbQueries(anime.title)])];
    const kinds=/movie|film|극장/i.test(String(anime.type||''))?['movie','tv']:['tv','movie'];
    find:for(const query of queries){
      for(const kind of kinds){
        const pick=await tmdbPick(query,kind).catch(()=>null);if(!pick)continue;
        const images=await tmdbFetch(`/${kind}/${pick.id}/images`,{include_image_language:'ko,null'}).catch(()=>null);if(!images)continue;
        const ranked=list=>(list||[]).slice().sort((a,b)=>(b.vote_average||0)-(a.vote_average||0)||(b.width||0)-(a.width||0));
        const backdrop=ranked((images.backdrops||[]).filter(item=>!item.iso_639_1))[0];banner=backdrop?`${TMDB_IMAGE}/w1280${backdrop.file_path}`:'';
        // An SVG logo is asked for as PNG, which TMDB renders from it.
        const files=ranked((images.logos||[]).filter(item=>item.iso_639_1==='ko')).slice(0,3).map(item=>item.file_path.replace(/\.svg$/i,'.png'));
        logos=(await Promise.all(files.map(async file=>({url:`${TMDB_IMAGE}/w500${file}`,light:await logoLightness(`${TMDB_IMAGE}/w300${file}`).catch(()=>null)})))).filter(item=>item.light!=null);
        break find;
      }
    }
  }
  // A miss is kept only when AniList answered: one it did not answer (its limit, no connection) is asked again next time.
  let answered=true;
  if(!banner)banner=await anilistBanner(anime).catch(()=>{answered=false;return ''});
  if(banner||logos.length||answered){artworkDisk[key]={banner,logos,time:Date.now()};writeCacheFile(artworkFile(),JSON.stringify(artworkDisk))}
  return {banner,logos};
}
// A Korean title as TMDB is searched for it: without the site's marks ("(자막)", "ORIGINAL"), the season or part
// ("3기", "시즌 2", "5부: 황금의 바람", a bare "3" after the name), then the part before a subtitle (":", " -", "~").
function koreanTmdbQueries(title){
  const text=String(title||'').normalize('NFKC');if(!hasHangul(text))return [];
  const base=text.replace(/\((?:자막|더빙|무삭제)\)|\[[^\]]*\]|(?<![A-Za-z])ORIGINAL(?![A-Za-z])/gi,' ').replace(/\s*(?:\d+\s*(?:기|부)|시즌\s*\d+)(?![가-힣]).*$/,'').replace(/(?<=[가-힣A-Za-z])\s+\d{1,2}$/,'').replace(/\s+/g,' ').trim();
  return [...new Set([base,base.split(/\s*[:：]\s*|\s+-\s*|\s*[~〜～]/)[0].trim()])].filter(query=>query.length>=2);
}
// How light a logo's lettering is: the mean luminance of its opaque pixels (0 black … 1 white).
async function logoLightness(url){
  const response=await fetch(url,{signal:AbortSignal.timeout(15000)});if(!response.ok)throw new Error(`HTTP ${response.status}`);
  const image=nativeImage.createFromBuffer(Buffer.from(await response.arrayBuffer()));if(image.isEmpty())throw new Error('logo image');
  const pixels=image.toBitmap();let sum=0,count=0;
  // BGRA, every fourth pixel is enough.
  for(let at=0;at+3<pixels.length;at+=16){if(pixels[at+3]<160)continue;sum+=(.0722*pixels[at]+.7152*pixels[at+1]+.2126*pixels[at+2])/255;count++}
  return count?Math.round(sum/count*100)/100:null;
}
// AniList's banner (a wide picture most series have), by the AniList or MAL id when known, else by the English or
// Japanese title: AniList does not know Korean ones.
async function anilistBanner(anime={}){
  const anilistId=Number(anime.anilistId)||null,malId=Number(anime.malId||(/^\d+$/.test(String(anime.mal_id??''))?anime.mal_id:''))||null;
  const search=[anime.title_english,anime.romaji,anime.title_japanese,anime.title].map(value=>String(value||'').trim()).find(value=>value&&!hasHangul(value))||'';
  if(!anilistId&&!malId&&!search)return '';
  const query='query($id:Int,$mal:Int,$search:String){Media(id:$id,idMal:$mal,search:$search,type:ANIME){bannerImage}}';
  const variables=anilistId?{id:anilistId}:malId?{mal:malId}:{search};
  return String((await anilist(query,variables))?.Media?.bannerImage||'');
}
// 회차 썸네일 for the episode lists (player's 회차 panel, 이어서 보기's sheet) where the source has none (Animenosub,
// Linkkf, 애니24, 링크애니, some Re:Anime episodes), from two places that need no key: AniList's streaming episodes
// (Crunchyroll's pictures, "Episode 3 - …"; most recent series) and Kitsu's episode pictures (older ones too), found
// through Kitsu's mapping of the work's MAL or AniList id. AniList is asked by the id it knows, else by the English or
// Japanese title. Episode number -> picture; Kitsu up to 600 episodes (20 a page, five pages at a time).
const kitsuJson=async url=>{const response=await fetch(url,{signal:AbortSignal.timeout(15000),headers:{Accept:'application/vnd.api+json','User-Agent':'LilacAnime-Desktop'}});if(!response.ok)throw new Error(`Kitsu HTTP ${response.status}`);return response.json()};
async function kitsuThumbnails(malId,anilistId){
  let kitsuId=null;
  for(const [site,id] of [['myanimelist/anime',malId],['anilist/anime',anilistId]]){
    if(!id||kitsuId)continue;
    const root=await kitsuJson(`https://kitsu.io/api/edge/mappings?filter[externalSite]=${site}&filter[externalId]=${id}&include=item`).catch(()=>null);
    kitsuId=root?.included?.find(item=>item.type==='anime')?.id||null;
  }
  if(!kitsuId)return {};
  const page=offset=>kitsuJson(`https://kitsu.io/api/edge/anime/${kitsuId}/episodes?page[limit]=20&page[offset]=${offset}&sort=number&fields[episodes]=number,thumbnail`);
  const first=await page(0),count=Math.min(600,Number(first.meta?.count)||0),pages=[first];
  for(let offset=20;offset<count;offset+=100)pages.push(...await Promise.all(Array.from({length:Math.min(5,Math.ceil((count-offset)/20))},(_,i)=>page(offset+i*20).catch(()=>({data:[]})))));
  const thumbs={};
  for(const item of pages.flatMap(root=>root.data||[])){const number=Number(item.attributes?.number),url=item.attributes?.thumbnail?.original||item.attributes?.thumbnail?.large;if(number>0&&/^https:/.test(url||''))thumbs[number]=url}
  return thumbs;
}
async function episodeThumbnails(anime={}){
  const anilistId=Number(anime.anilistId)||null,malId=Number(anime.malId||(/^\d+$/.test(String(anime.mal_id??''))?anime.mal_id:''))||null;
  const search=[anime.title_english,anime.romaji,anime.title_japanese,anime.title].map(value=>String(value||'').trim()).find(value=>value&&!hasHangul(value))||'';
  let media=null,unanswered=false;
  if(anilistId||malId||search)media=(await anilist('query($id:Int,$mal:Int,$search:String){Media(id:$id,idMal:$mal,search:$search,type:ANIME){id idMal streamingEpisodes{title thumbnail}}}',anilistId?{id:anilistId}:malId?{mal:malId}:{search}).catch(()=>{unanswered=true;return null}))?.Media||null;
  const kitsu=await kitsuThumbnails(malId||media?.idMal,anilistId||media?.id).catch(()=>({})),thumbs={...kitsu};
  for(const item of media?.streamingEpisodes||[]){const number=Number(String(item.title||'').match(/^Episode\s+(\d+)/i)?.[1]);if(number>0&&/^https:/.test(item.thumbnail||''))thumbs[number]=item.thumbnail}
  // Nothing found because AniList did not answer: not kept for the session (see episode:thumbnails), asked again later.
  if(unanswered&&!Object.keys(thumbs).length)throw new Error('AniList 회차 썸네일을 받지 못했습니다.');
  return thumbs;
}
// Fallbacks when TMDB has no Korean name (or no key is set): AniList's Korean synonyms, then the Korean
// Wikidata labels of the work and its series, looked up by MAL/AniList ID.
function titleCompareKey(value=''){return String(value).normalize('NFKC').toLowerCase().replace(/…/g,'...').replace(/[\s:：'’"“”!！?？.,·・\-–—~〜()（）]/g,'')}
async function anilistMedia(title,anime){
  // Without an ID, prefer an exact title match, then a TV series: the top hit can be a spin-off
  // ("Frieren" returns the mini anime first).
  const id=Number(anime.anilistId)||null;
  const query=`query($id:Int,$search:String){Page(perPage:5){media(id:$id,search:$search,type:ANIME,sort:SEARCH_MATCH){id idMal format synonyms title{romaji english}}}}`;
  // Throws when AniList did not answer (its limit, no connection): callers must not keep that as "no such work".
  const list=(await anilist(query,id?{id}:{search:String(title||'').replace(/…/g,'...')}))?.Page?.media||[],same=value=>titleCompareKey(value||'')===titleCompareKey(title);
  return list.find(item=>same(item.title?.english)||same(item.title?.romaji))||list.find(item=>item.format==='TV')||list[0]||null;
}
async function wikidataKoreanTitles(malId,anilistId){
  const where=[malId&&`{?item wdt:P4086 "${malId}"}`,anilistId&&`{?item wdt:P8729 "${anilistId}"}`].filter(Boolean).join(' UNION ');if(!where)return [];
  const sparql=`SELECT ?ko ?seriesKo WHERE { ${where} OPTIONAL{?item rdfs:label ?ko FILTER(lang(?ko)="ko")} OPTIONAL{?item wdt:P179 ?series. ?series rdfs:label ?seriesKo FILTER(lang(?seriesKo)="ko")} } LIMIT 5`;
  const response=await fetch(`https://query.wikidata.org/sparql?format=json&query=${encodeURIComponent(sparql)}`,{signal:AbortSignal.timeout(25000),headers:{Accept:'application/sparql-results+json','User-Agent':`LilacAnime-Desktop/${app.getVersion()} (https://github.com/whispelyn-byte/LilacAnime-desktop)`}});
  return response.ok?((await response.json())?.results?.bindings||[]).flatMap(row=>[row.ko?.value,row.seriesKo?.value]):[];
}
// Order: TMDB (needs the user's key), then AniList, then Wikidata; each is only asked when the previous
// one found nothing.
// --- Anissia's catalog as a source of Korean titles ---
// Without a TMDB key most of a season's shows had no Korean title (AniList hardly has any, Wikidata has no page for a
// new season yet), and Kairan, Csora and Anissia were searched with the English title: of 40 shows airing in October
// 2026, Kairan found 0, Csora 2 and Anissia 8, though Anissia listed subtitles for most of them. Anissia names every
// show it lists in Korean beside its Japanese title and start date, so a show is matched to it by its Japanese title
// (its season and start date choosing between entries), and that Korean name is searched first. The whole catalog
// (about 3,600 shows, 30 a page) is kept on disk and read again daily.
let anissiaCatalogData=null,anissiaCatalogLoad=null;
async function anissiaCatalog(){
  const file=path.join(app.getPath('userData'),'anissia-catalog.json');
  if(!anissiaCatalogData){try{anissiaCatalogData=JSON.parse(fs.readFileSync(file,'utf8'))}catch{anissiaCatalogData=null}}
  if(anissiaCatalogData?.items?.length&&Date.now()-anissiaCatalogData.time<24*60*60*1000)return anissiaCatalogData.items;
  anissiaCatalogLoad||=(async()=>{
    const first=await anissiaFetch('/anime/list/0'),pages=Number(first?.totalPages)||1,all=[...(first?.content||[])];let next=1;
    await Promise.all(Array.from({length:6},async()=>{while(next<pages){const page=next++;all.push(...((await anissiaFetch(`/anime/list/${page}`))?.content||[]))}}));
    const items=[...new Map(all.map(item=>[item.animeNo,{no:item.animeNo,subject:String(item.subject||''),original:String(item.originalSubject||''),start:String(item.startDate||'')}])).values()];
    if(!items.length)throw new Error('Anissia 작품 목록이 비어 있습니다.');
    anissiaCatalogData={time:Date.now(),items};writeCacheFile(file,JSON.stringify(anissiaCatalogData))
    return items;
  })().catch(error=>{if(anissiaCatalogData?.items?.length)return anissiaCatalogData.items;throw error}).finally(()=>{anissiaCatalogLoad=null});
  return anissiaCatalogLoad;
}
// A work's Japanese title, start (ms) and format: from its card when it has the Japanese title, else its provider
// (Re:Anime, Miruro), else AniList by id.
const nativeInfoCache=new Map();
function nativeInfo(anime={}){
  const key=`${anime.provider||''}:${anime.id||anime.anilistId||anime.title||''}`;if(nativeInfoCache.has(key))return nativeInfoCache.get(key);
  const day=date=>date?.year?Date.UTC(date.year,(date.month||1)-1,date.day||1):NaN;
  const work=(async()=>{
    if(anime.title_japanese)return {native:String(anime.title_japanese),start:Date.parse(String(anime.aired||'').split(' ')[0])||NaN,format:String(anime.type||'')};
    if(anime.provider==='reanime'&&anime.id){const root=await providerFetch(`${REANIME_WEB}/api/v1/anime/${encodeURIComponent(anime.id)}`,{json:true,referer:`${REANIME_WEB}/`}),media=root?.data||root;return {native:String(media?.title?.native||''),start:day(media?.start_date||media?.startDate),format:String(media?.format||'')}}
    if(anime.provider==='miruro'&&anime.id){const media=await miruroApi(`anime/${anime.id}`);return {native:String(media?.title?.native||''),start:Date.parse(media?.started_on||'')||NaN,format:String(media?.format||'')}}
    if(Number(anime.anilistId)){
      const media=(await anilist('query($id:Int){Media(id:$id,type:ANIME){format startDate{year month day} title{native}}}',{id:Number(anime.anilistId)}))?.Media||null;return {native:String(media?.title?.native||''),start:day(media?.startDate),format:String(media?.format||'')};
    }
    return {native:'',start:NaN,format:''};
  })().catch(()=>{nativeInfoCache.delete(key);return {native:'',start:NaN,format:''}});
  nativeInfoCache.set(key,work);if(nativeInfoCache.size>500)nativeInfoCache.delete(nativeInfoCache.keys().next().value);
  return work;
}
// A Japanese title's season ("第3期", "3期", "2nd Season", "Season 2", a closing roman numeral), and the title without it,
// spaces and punctuation ("薬屋のひとりごと 第3期" → "薬屋のひとりごと").
const JAPANESE_SEASON=/第\s*([0-9一二三四五六七八九]+)\s*(?:期|シーズン|クール)|([0-9]+)\s*期|([0-9]+)(?:st|nd|rd|th)\s*season|season\s*([0-9]+)/i;
function japaneseSeason(text=''){
  const value=String(text).normalize('NFKC'),match=value.match(JAPANESE_SEASON);
  if(match){const n=match[1]||match[2]||match[3]||match[4];return Number(n)||'一二三四五六七八九'.indexOf(n)+1||null}
  const roman=value.match(/(?:^|\s)(II|III|IV|V)\s*$/);return roman?{II:2,III:3,IV:4,V:5}[roman[1]]:null;
}
const japaneseKey=(text='')=>String(text).normalize('NFKC').toLowerCase().replace(new RegExp(JAPANESE_SEASON.source,'gi'),'').replace(/(?:^|\s)(?:ii|iii|iv|v)\s*$/,'').replace(/[\s\p{P}\p{S}]/gu,'');
// Anissia's search also reads the Japanese title (its originalTitle field): asked with the title less its season, it
// gives the series' seasons and movies in one request, entries added today included. The daily catalog is read when
// the search fails or finds none.
async function anissiaByNative(native){
  const query=String(native).normalize('NFKC').replace(new RegExp(JAPANESE_SEASON.source,'gi'),' ').replace(/(?:^|\s)(?:II|III|IV|V)\s*$/,' ').replace(/[「」『』【】〈〉《》]/g,' ').replace(/\s+/g,' ').trim();
  if(query.length<2)return [];
  const page=await anissiaFetch(`/anime/list/0?q=${encodeURIComponent(query)}`);
  return (page?.content||[]).map(item=>({no:item.animeNo,subject:String(item.subject||''),original:String(item.originalSubject||''),start:String(item.startDate||'')}));
}
async function anissiaKoreanTitle(anime={},title=''){
  const info=await nativeInfo(anime),key=japaneseKey(info.native);if(key.length<2)return '';
  const matching=items=>items.filter(item=>{const other=japaneseKey(item.original);return other&&(other===key||Math.min(other.length,key.length)>=5&&(other.startsWith(key)||key.startsWith(other)))});
  let hits=matching(await anissiaByNative(info.native).catch(()=>[]));
  if(!hits.length)hits=matching(await anissiaCatalog());
  if(!hits.length)return '';
  const movie=/MOVIE/i.test(info.format)||/劇場版/.test(info.native),season=japaneseSeason(info.native)??titleSeason(title)??1;
  const seasonOf=item=>communitySeason(item.subject)??japaneseSeason(item.original)??(Number(String(item.subject).match(/[가-힣]\s+([2-9])$/)?.[1])||1);
  const pool=hits.filter(item=>/극장판|劇場版/.test(`${item.subject} ${item.original}`)===movie);
  const away=item=>{const start=Date.parse(item.start);return Number.isFinite(start)&&Number.isFinite(info.start)?Math.abs(start-info.start):Infinity};
  const nearest=list=>list.slice().sort((a,b)=>away(a)-away(b)||String(b.start).localeCompare(String(a.start)))[0]?.subject||'';
  const same=pool.filter(item=>seasonOf(item)===season);if(same.length)return nearest(same);
  // A later season named without its number on one side: the entry that started within a month of the show.
  const close=pool.filter(item=>away(item)<35*24*60*60*1000);if(close.length)return nearest(close);
  return season===1?nearest(pool):'';
}
async function koreanTitleCandidates(title,anime={}){
  const original=String(title||'').trim();if(!original||/[가-힣]/.test(original))return original?[original]:[];
  // v2: Anissia's name first (see anissiaCatalog); names kept from before it are looked up again once.
  const tmdb=Boolean(tmdbKey()),key=`v2:${tmdb?'tmdb':'free'}:${anime.id||original}`;if(koreanTitleCache.has(key))return koreanTitleCache.get(key);
  const disk=readKoreanTitleCache();if(Array.isArray(disk[key])&&disk[key].length){koreanTitleCache.set(key,disk[key]);return disk[key]}
  const found=[],add=value=>{const clean=String(value||'').replace(/\((?:애니메이션|TV|애니)[^)]*\)/g,'').replace(/\s+/g,' ').trim();if(/[가-힣]{2}/.test(clean)&&!found.includes(clean))found.push(clean)};
  const anissia=await anissiaKoreanTitle(anime,original).catch(()=>'');
  // Anissia keeps a remake's year in its name ("란마 1/2 (2024) 3기"), which blog posts leave out.
  if(anissia){add(anissia);add(anissia.replace(/\s*\((?:19|20)\d{2}\)\s*/g,' '));rememberKoreanDisplayTitle(anime,anissia)}
  if(tmdb){
    // Re:ANIME and Miruro also know the Japanese title, which TMDB matches as the original name.
    const native=(await nativeInfo(anime)).native;
    (await tmdbKoreanTitles([original,native]).catch(()=>[])).forEach(add);
  }
  let media=null,unanswered=false;
  if(!found.length){media=await anilistMedia(original,anime).catch(()=>{unanswered=true;return null});(media?.synonyms||[]).forEach(add)}
  if(!found.length){const malId=Number(anime.malId)||media?.idMal||null,anilistId=Number(anime.anilistId)||media?.id||null;(await wikidataKoreanTitles(malId,anilistId).catch(()=>[])).forEach(add)}
  // Nothing found while AniList did not answer (its limit): asked again next time instead of kept for the session.
  const result=found.length?found:[original];if(found.length||!unanswered)koreanTitleCache.set(key,result);
  if(found.length){disk[key]=found;writeCacheFile(koreanTitleCacheFile(),JSON.stringify(disk))}
  return result;
}
// Display titles (설정 > 작품 제목 표시). Korean names come from the same TMDB → AniList → Wikidata lookup as the
// subtitle search, English names from the provider, AniList (by ID) or TMDB. Results, misses included, are
// kept on disk for a week so lists do not repeat the lookups.
const DISPLAY_TITLE_TTL=7*24*60*60*1000;
let displayTitleDisk=null;
function displayTitleFile(){return path.join(app.getPath('userData'),'display-title-cache.json')}
function displayTitleStore(){if(!displayTitleDisk){try{displayTitleDisk=JSON.parse(fs.readFileSync(displayTitleFile(),'utf8'))||{}}catch{displayTitleDisk={}}}return displayTitleDisk}
let displayTitleSaveTimer=null;
function saveDisplayTitles(){clearTimeout(displayTitleSaveTimer);displayTitleSaveTimer=setTimeout(()=>writeCacheFile(displayTitleFile(),JSON.stringify(displayTitleStore())),1000)}
const hasHangul=value=>/[가-힣]/.test(String(value||''));
async function englishTitleFor(anime){
  if(anime.title_english&&!hasHangul(anime.title_english))return anime.title_english;
  if(anime.title&&!hasHangul(anime.title))return anime.title;
  if(Number(anime.anilistId)){
    const media=await anilistMedia(anime.title||'',{anilistId:anime.anilistId}).catch(()=>null);
    if(media?.title?.english||media?.title?.romaji)return media.title.english||media.title.romaji;
  }
  if(tmdbKey()&&anime.title){
    // TMDB matches the Korean translation and answers in the requested language.
    for(const kind of ['tv','movie']){
      const root=await tmdbFetch(`/search/${kind}`,{query:anime.title,language:'en-US',include_adult:'false'}).catch(()=>null);
      const item=(root?.results||[]).find(result=>(result.genre_ids||[]).includes(16));
      if(item&&(item.name||item.title)&&!hasHangul(item.name||item.title))return item.name||item.title;
    }
  }
  return anime.title_japanese||'';
}
// A Korean name found for the subtitle search (Anissia's) is shown for the work too, when it had none.
function rememberKoreanDisplayTitle(anime={},ko=''){
  const key=`${anime.provider||'jikan'}:${anime.id??anime.mal_id}`,store=displayTitleStore();
  if(!anime.id&&anime.mal_id==null||store[key]?.ko)return;
  store[key]={...store[key],ko,src:'anissia',time:Date.now()};saveDisplayTitles();
}
// report.unanswered: AniList did not answer (its limit, no connection), so "no Korean name" is not known yet.
async function displayKoreanTitle(title,anime,report={}){
  if(tmdbKey()){const found=(await tmdbKoreanTitles([title],{light:true}).catch(()=>[])).find(hasHangul);if(found)return found}
  // Anissia's name (by the Japanese title) when the card has the Japanese title or comes from Re:Anime or Miruro.
  if(anime.title_japanese||['reanime','miruro'].includes(anime.provider)){const found=await anissiaKoreanTitle(anime,title).catch(()=>'');if(found)return found}
  const clean=cleanKoreanTitle;
  const media=await anilistMedia(title,anime).catch(()=>{report.unanswered=true;return null}),synonym=(media?.synonyms||[]).map(clean).find(value=>/[가-힣]{2}/.test(value));if(synonym)return synonym;
  const malId=Number(anime.malId)||media?.idMal||null,anilistId=Number(anime.anilistId)||media?.id||null;
  return (await wikidataKoreanTitles(malId,anilistId).catch(()=>[])).map(clean).find(value=>/[가-힣]{2}/.test(value))||'';
}
async function resolveDisplayTitle(anime={}){
  const key=`${anime.provider||'jikan'}:${anime.id??anime.mal_id}`,store=displayTitleStore(),cached=store[key];
  const title=String(anime.title||'').trim();
  // Names are shown cleaned and with their season (see withSeason). TMDB's name comes first: one filled in from Wikidata
  // by the catalog index, or kept from before names said where they came from, is looked up again once (with a TMDB key).
  // A work kept without a Korean name from before Anissia was asked is looked up again once.
  const stale=cached&&!hasHangul(title)&&(tmdbKey()&&(!cached.src||cached.src==='wikidata')||!cached.ko&&!cached.anissia);
  if(cached&&!stale&&Date.now()-cached.time<DISPLAY_TITLE_TTL)return {key,ko:withSeason(cached.ko||'',title,anime.type),en:cached.en||''};
  const report={};
  const ko=hasHangul(title)?title:await displayKoreanTitle(title,anime,report).catch(()=>{report.unanswered=true;return ''});
  const en=await englishTitleFor(anime).catch(()=>'');
  const merged={ko:ko||cached?.ko||'',en:en||cached?.en||''};
  // A miss is kept for the week only when the lookup was answered: AniList's limit (30 requests a minute, easily met by
  // a page of cards) used to leave a work without its Korean name for seven days.
  if(merged.ko||!report.unanswered){store[key]={...merged,src:'lookup',anissia:true,time:Date.now()};saveDisplayTitles()}
  merged.ko=withSeason(merged.ko,title,anime.type);
  return {key,...merged};
}
// --- Catalog title indexes (Re:Anime, Animenosub) ----------------------------------------------
// The whole catalog of a source, so a Korean search also finds titles never shown in the app. Korean names go into
// the display-title store: Wikidata in one query by AniList id (Re:Anime), then a TMDB lookup for each remaining
// entry (needs the key), in catalog order, in the background. Lists are refreshed daily; every entry is looked up
// once (misses again after 30 days). Kept on disk per source.
const DAY=24*60*60*1000;
const CATALOGS={
  // Re:Anime: about 20,000 entries, 100 per request, most popular first.
  reanime:{label:'Re:Anime',fetch:fetchReanimeCatalog,wikidata:true},
  // Animenosub: the anime sitemaps list every series (about 1,400) with its poster, newest first. The address only
  // gives a lossy title ("im-looking-for-a-zombie"), so the series page is read once for the real one.
  animenosub:{label:'Animenosub',fetch:fetchAnimenosubCatalog,title:animenosubRealTitle},
  // Linkkf titles are already Korean, so only the list is loaded.
  linkkf:{label:'Linkkf',fetch:downloadLinkkfCatalog,korean:false}
};
const catalogIndexes={};
let catalogIndexRunning=false,catalogRetryTimer=null,catalogTitleRetryTimer=null;
// activeCatalogSource (declared with the Linkkf catalog): the source in use; only that one loads in the background.
function catalogIndex(provider){
  if(catalogIndexes[provider])return catalogIndexes[provider];
  const index={items:[],updated:0,wikidata:0,tried:{},status:'idle'};
  const file=name=>path.join(app.getPath('userData'),`${provider}-${name}.json`);
  try{Object.assign(index,JSON.parse(fs.readFileSync(file('index'),'utf8')))}catch{/* first run */}
  if(provider==='reanime'&&Number(index.metadataVersion||0)<1){index.items=[];index.updated=0;index.metadataVersion=1;}
  try{index.tried={...index.tried,...JSON.parse(fs.readFileSync(file('tried'),'utf8'))}}catch{/* none yet */}
  return catalogIndexes[provider]=index;
}
// A cache file written in the background and whole: to a temporary file renamed over it, so quitting mid-write leaves
// the previous file (a cut-off Re:Anime index, 14 MB, was read as none and downloaded again), and without holding up the
// main process, which also serves the player's stream. Writes of one file go one after another, the latest last.
const cacheWrites=new Map();
function writeCacheFile(file,text){
  const write=()=>{const temp=`${file}.${process.pid}.tmp`;return fs.promises.writeFile(temp,text,'utf8').then(()=>fs.promises.rename(temp,file)).catch(()=>fs.promises.rm(temp,{force:true}).catch(()=>{}))};
  const next=(cacheWrites.get(file)||Promise.resolve()).then(write);cacheWrites.set(file,next);
  next.finally(()=>{if(cacheWrites.get(file)===next)cacheWrites.delete(file)});
  return next;
}
// The list (several MB) is written when it changes; the small "looked up" marks separately while TMDB runs.
const indexSaveTimers={};
function saveCatalogFile(provider,name,value){const key=`${provider}-${name}`;clearTimeout(indexSaveTimers[key]);indexSaveTimers[key]=setTimeout(()=>writeCacheFile(path.join(app.getPath('userData'),`${key}.json`),JSON.stringify(value())),2000)}
function saveCatalogIndex(provider){const index=catalogIndex(provider);saveCatalogFile(provider,'index',()=>({items:index.items,updated:index.updated,wikidata:index.wikidata,metadataVersion:index.metadataVersion||0}))}
function saveCatalogTried(provider){const index=catalogIndex(provider);saveCatalogFile(provider,'tried',()=>index.tried)}

// 전체 sorted (popular: 인기순, year: 최신순, score: 평점순), a page at a time. RE:Anime and Linkkf from their whole list on
// disk (the background index), so the order is the whole catalog's; Miruro, Animenosub and 링크애니 (인기순: its TOP) by the site. A year's order
// leaves out what has not come out yet. pending: the list on disk is not there yet (it is loading in the background).
const SORTED_PAGE=36,sortedLists=new Map();
function sortedFromIndex(provider,sort){
  const index=catalogIndex(provider),key=`${provider}:${sort}`,cached=sortedLists.get(key);
  if(!index.items.length)return null;
  if(cached&&cached.items===index.items)return cached.list;
  const number=value=>Number(value)||0,now=new Date(),today=now.getFullYear()*10000+(now.getMonth()+1)*100+now.getDate(),released=item=>(number(item.availableEpisodes)>0||!/not yet/i.test(String(item.status||'')))&&releaseDate(item)<=today;
  const order=index.items.map((item,at)=>({item,at})),by={
    popular:(a,b)=>number(b.item.popularity)-number(a.item.popularity)||a.at-b.at,
    score:(a,b)=>number(b.item.score)-number(a.item.score)||number(b.item.popularity)-number(a.item.popularity)||a.at-b.at,
    year:(a,b)=>compareRelease(a.item,b.item)||number(b.item.popularity)-number(a.item.popularity)||a.at-b.at}[sort];
  if(!by)return null;
  const list=order.filter(({item})=>sort!=='year'||released(item)).sort(by).map(({item})=>item);
  sortedLists.set(key,{items:index.items,list});return list;
}
async function sortedCatalog(provider,sort,offset){
  if(sort==='updated')return catalogUpdates.page(provider,offset);
  if(provider==='reanime'||provider==='linkkf'){
    const list=sortedFromIndex(provider,sort);if(!list)return {data:[],offset:0,nextOffset:0,done:true,pending:true};
    const at=Math.max(0,Number(offset)||0);return {data:list.slice(at,at+SORTED_PAGE),offset:at,nextOffset:at+SORTED_PAGE,total:list.length,done:at+SORTED_PAGE>=list.length};
  }
  if(provider==='miruro'){
    // offset is the cursor of the next page. A year's order starts with announced shows, passed over until enough are found.
    const wanted={popular:'-popularity',score:'-score',year:'-started_on'}[sort],thisYear=new Date().getFullYear(),data=[];let cursor=offset||undefined,more=true;
    for(let tries=0;tries<20&&more&&data.length<15;tries++){
      const root=await miruroApi('anime',{sort:wanted,limit:15,cursor});
      data.push(...(root.data||[]).filter(raw=>sort!=='year'||(raw.status!=='NOT_YET_RELEASED'&&Number(raw.season_year)&&Number(raw.season_year)<=thisYear)).map(miruroItem));
      cursor=root.next_cursor||undefined;more=Boolean(root.has_more&&cursor);
    }
    return {data,offset,nextOffset:cursor||null,done:!more};
  }
  if(provider==='ohli24'&&sort==='popular'){
    const list=await ohliPopular(),at=Math.max(0,Number(offset)||0);
    return {data:list.slice(at,at+SORTED_PAGE),offset:at,nextOffset:at+SORTED_PAGE,total:list.length,done:at+SORTED_PAGE>=list.length};
  }
  if(provider==='linkani'&&sort==='popular'){
    const page=Math.max(1,Number(offset)||1),data=linkaniItems(await linkaniFetch(`${LINKANI_WEB}/label/topday/${page>1?`page/${page}/`:''}`));
    return {data,offset:page,nextOffset:page+1,done:!data.length};
  }
  if(provider==='animenosub'){
    const page=Math.max(1,Number(offset)||1),order={popular:'popular',score:'rating',year:'latest'}[sort];
    const $=cheerio.load(await providerFetch(`${ANIMENOSUB_WEB}/anime/?${page>1?`page=${page}&`:''}order=${order}`,{referer:`${ANIMENOSUB_WEB}/`})),cards=$('article.bs');
    return {data:animenosubList(cards.map((_,node)=>$.html(node)).get().join('')),offset:page,nextOffset:page+1,done:!cards.length};
  }
  throw new Error('이 소스는 정렬을 지원하지 않습니다.');
}
const indexKorean=(provider,item)=>withSeason(displayTitleStore()[`${provider}:${item.id}`]?.ko||'',item.title,item.type);
function catalogIndexState(){return {tmdb:Boolean(tmdbKey()),sources:Object.entries(CATALOGS).filter(([provider])=>provider===activeCatalogSource).map(([provider,{label,korean}])=>{const index=catalogIndex(provider);return {provider,label,status:index.status,error:index.tmdbError||null,retryAt:index.tmdbRetryAt||0,total:index.items.length,korean:korean===false?null:index.items.filter(item=>indexKorean(provider,item)).length}})}}
function reportCatalogIndex(provider,status){
  catalogIndex(provider).status=status;const state=catalogIndexState();
  BrowserWindow.getAllWindows().forEach(win=>{if(!win.isDestroyed())win.webContents.send('catalog-index:state',state)});
}
// The bare name is kept (cleaned and given its season when shown); src says where it came from.
function storeIndexKorean(provider,item,ko,src){
  if(!withSeason(ko,item.title,item.type))return;
  const key=`${provider}:${item.id}`,store=displayTitleStore();store[key]={ko,en:store[key]?.en||item.title,src,time:Date.now()};
}
async function fetchReanimeCatalog(){
  const page=offset=>providerFetch(`${REANIME_WEB}/api/v1/search?limit=100&offset=${offset}`,{json:true,referer:`${REANIME_WEB}/search`});
  const first=await page(0),total=Number(first?.total)||0,roots=[first],offsets=[];
  for(let offset=100;offset<total;offset+=100)offsets.push(offset);
  let next=0;
  // Stops when another source is selected (the list is then incomplete and dropped below).
  await Promise.all(Array.from({length:4},async()=>{while(next<offsets.length&&activeCatalogSource==='reanime'){const offset=offsets[next++];for(let attempt=0;attempt<2;attempt++){try{roots.push(await page(offset));break}catch{/* once more */}}}}));
  const items=new Map();
  for(const root of roots){
    const popularity=new Map((root?.results||[]).map(raw=>[String(raw.anime_id),Number(raw.popularity)||0]));
    for(const item of reanimeItems(root)){delete item.synopsis;item.popularity=popularity.get(String(item.id))||0;items.set(item.id,item)}
  }
  // A partial download keeps the previous list.
  if(!total||items.size<total*.9)throw new Error(`Re:Anime 목록을 다 받지 못했습니다 (${items.size}/${total}).`);
  return [...items.values()].sort((a,b)=>b.popularity-a.popularity);
}
async function fetchAnimenosubCatalog(previous=[]){
  const known=new Map(previous.map(item=>[item.id,item])),index=await providerFetch(`${ANIMENOSUB_WEB}/sitemap_index.xml`,{referer:`${ANIMENOSUB_WEB}/`});
  const maps=[...index.matchAll(/<loc>([^<]*\/anime-sitemap\d*\.xml)<\/loc>/g)].map(match=>match[1]);
  if(!maps.length)throw new Error('Animenosub 사이트맵을 찾지 못했습니다.');
  const items=[],seen=new Set();
  for(const map of maps){
    if(activeCatalogSource!=='animenosub')throw new Error('다른 소스로 바뀌었습니다.');
    const xml=await providerFetch(map,{referer:`${ANIMENOSUB_WEB}/`});
    for(const [,block] of xml.matchAll(/<url>([\s\S]*?)<\/url>/g)){
      const slug=block.match(/<loc>[^<]*\/anime\/([^/<]+)\/?<\/loc>/)?.[1]?.toLowerCase();if(!slug||seen.has(slug))continue;seen.add(slug);
      const old=known.get(slug),poster=block.match(/<image:loc>([^<]*)<\/image:loc>/)?.[1]||'';
      items.push(old||{provider:'animenosub',id:slug,mal_id:`animenosub:${slug}`,title:slug.replace(/-+/g,' ').replace(/\b\w/g,c=>c.toUpperCase()),title_english:'',images:{webp:{large_image_url:poster}},score:null,year:'',type:'Anime',episodes:null,genres:[],studios:[],url:`${ANIMENOSUB_WEB}/anime/${slug}/`,slugTitle:true});
    }
  }
  return items;
}
async function animenosubRealTitle(item){
  if(!item.slugTitle)return;
  const title=animenosubDetail(await providerFetch(item.url,{referer:`${ANIMENOSUB_WEB}/`}),item).title;
  if(title){item.title=title;delete item.slugTitle}
}
async function wikidataKoreanByAnilist(){
  const query='SELECT ?al ?ko WHERE { ?item wdt:P8729 ?al . ?item rdfs:label ?ko FILTER(LANG(?ko)="ko") }';
  const response=await fetch(`https://query.wikidata.org/sparql?query=${encodeURIComponent(query)}`,{signal:AbortSignal.timeout(90000),headers:{Accept:'application/sparql-results+json','User-Agent':`LilacAnime-Desktop/${app.getVersion()} (https://github.com/whispelyn-byte/LilacAnime-desktop)`}});
  if(!response.ok)throw new Error(`Wikidata HTTP ${response.status}`);
  const map=new Map();for(const row of (await response.json())?.results?.bindings||[]){const id=Number(row.al?.value),ko=String(row.ko?.value||'').trim();if(id&&/[가-힣]/.test(ko)&&!map.has(id))map.set(id,ko)}
  return map;
}
async function refreshCatalogList(provider){
  const index=catalogIndex(provider);
  if(index.items.length&&Date.now()-index.updated<DAY)return;
  reportCatalogIndex(provider,'catalog');
  try{index.items=await CATALOGS[provider].fetch(index.items);index.updated=Date.now();saveCatalogIndex(provider)}catch{
    // The previous list stays; the download is tried again in 30 minutes, also while the source is down.
    clearTimeout(catalogRetryTimer);catalogRetryTimer=setTimeout(()=>buildCatalogIndexes().catch(()=>{}),30*60*1000);catalogRetryTimer.unref?.();
  }
  if(CATALOGS[provider].wikidata&&index.items.length&&Date.now()-index.wikidata>7*DAY){
    reportCatalogIndex(provider,'wikidata');
    try{const map=await wikidataKoreanByAnilist();for(const item of index.items)if(item.anilistId&&map.has(item.anilistId)&&!indexKorean(provider,item))storeIndexKorean(provider,item,map.get(item.anilistId),'wikidata');saveDisplayTitles();index.wikidata=Date.now();saveCatalogIndex(provider)}catch{/* next run */}
  }
  reportCatalogIndex(provider,index.items.length?'waiting':'error');
}
// Six entries at a time; the shared TMDB client spaces individual HTTP requests.
async function lookupCatalogKorean(provider){
  if(CATALOGS[provider].korean===false)return true;
  clearTimeout(catalogTitleRetryTimer);catalogTitleRetryTimer=null;
  // Legacy numeric marks included request failures. Recheck unknown titles once; keep known Korean titles.
  // Only a completed search gets a {time} mark, including a valid search with no Korean result.
  const index=catalogIndex(provider),queue=index.items.filter(item=>!indexKorean(provider,item)&&!(Date.now()-(index.tried[item.id]?.time||0)<30*DAY));
  index.tmdbError=null;index.tmdbRetryAt=0;
  let done=0,titled=false,failed=false;
  while(tmdbKey()&&queue.length&&activeCatalogSource===provider&&!failed){
    reportCatalogIndex(provider,'tmdb');
    await Promise.all(queue.splice(0,6).map(async item=>{
      let stage='source';
      try{
        // A failed series-page request must not cache a miss for an incomplete slug title.
        if(item.slugTitle){await CATALOGS[provider].title?.(item);titled=true}
        stage='tmdb';
        const ko=(await tmdbKoreanTitles([item.title],{light:true,background:true})).find(hasHangul);
        index.tried[item.id]={time:Date.now()};if(ko)storeIndexKorean(provider,item,ko,'tmdb');
      }catch(error){
        failed=true;
        // Only fixed codes/statuses reach the renderer; network errors can contain a URL with the API key.
        const code=stage==='source'?'source':['auth','rate-limit','timeout','network','response','http'].includes(error.code)?error.code:'network';
        if(!index.tmdbError||code==='auth')index.tmdbError={code,status:Number(error.status)||0};
        index.tmdbRetryAt=Math.max(index.tmdbRetryAt,Date.now()+Math.max(code==='auth'?30*60*1000:60*1000,Number(error.retryAfterMs)||0));
      }
    }));
    if(++done%50===0){saveDisplayTitles();saveCatalogTried(provider);if(titled){saveCatalogIndex(provider);titled=false}}
    await new Promise(resolve=>setTimeout(resolve,200));
  }
  if(done){saveDisplayTitles();saveCatalogTried(provider);if(titled)saveCatalogIndex(provider)}
  if(failed&&activeCatalogSource===provider&&tmdbKey()){
    catalogTitleRetryTimer=setTimeout(()=>buildCatalogIndexes().catch(()=>{}),Math.max(0,index.tmdbRetryAt-Date.now()));catalogTitleRetryTimer.unref?.();
  }
  return !failed;
}
async function buildCatalogIndexes(){
  if(catalogIndexRunning)return;catalogIndexRunning=true;
  try{
    // Again when the source changed while this ran.
    for(let provider=activeCatalogSource;CATALOGS[provider];provider=activeCatalogSource!==provider?activeCatalogSource:null){
      await refreshCatalogList(provider);const complete=await lookupCatalogKorean(provider);
      if(activeCatalogSource===provider)reportCatalogIndex(provider,!complete?'tmdb-error':catalogIndex(provider).items.length?'ready':'error');
    }
  }finally{catalogIndexRunning=false}
}
// Korean search over a whole catalog, in catalog order: the Korean names found so far, then the entries whose own
// (English) title contains an English name of the query. Animenosub has no bulk Korean source like Re:Anime's
// Wikidata, so most of its entries are only reached the second way until TMDB has gone through the list; Re:Anime
// answers from its Korean names alone, without waiting for the TMDB / AniList lookup.
async function searchCatalogIndex(provider,query){
  const key=titleCompareKey(query);if(!key||!CATALOGS[provider])return [];
  const items=catalogIndex(provider).items,korean=items.filter(item=>{const ko=indexKorean(provider,item);return ko&&titleCompareKey(ko).includes(key)});
  const english=CATALOGS[provider].wikidata?[]:(await titleSearchVariants(query).catch(()=>[])).filter(value=>!hasHangul(value)).map(titleCompareKey).filter(value=>value.length>=6);
  const seen=new Set(korean),byEnglish=english.length?items.filter(item=>!seen.has(item)&&english.some(value=>titleCompareKey(item.title).includes(value))):[];
  return [...korean,...byEnglish].slice(0,60).map(({slugTitle,popularity,...item})=>item);
}
// Other-language spellings of a search query, so Korean and English searches both reach every source. The
// renderer and the catalog search ask for the same query at once, so lookups are shared for a few minutes.
const titleVariantCache=new Map();
function titleSearchVariants(query){
  const text=String(query||'').trim();if(!text)return Promise.resolve([]);
  const cached=titleVariantCache.get(text);if(cached&&Date.now()-cached.time<5*60*1000)return cached.promise;
  if(titleVariantCache.size>100)titleVariantCache.clear();
  const promise=lookupTitleVariants(text);titleVariantCache.set(text,{time:Date.now(),promise});promise.catch(()=>titleVariantCache.delete(text));
  return promise;
}
async function lookupTitleVariants(text){
  const korean=hasHangul(text),variants=new Set(),key=titleCompareKey(text);
  // Every title already shown in the other language whose shown name contains the query (all of them, so a
  // series with several seasons or movies is found whole), then TMDB / AniList for titles not seen yet.
  for(const entry of Object.values(displayTitleStore())){
    const ko=withSeason(entry.ko||'',entry.en||''),from=korean?ko:entry.en,to=korean?entry.en:ko;
    if(from&&to&&titleCompareKey(from).includes(key))variants.add(to);
  }
  const [tv,movie,media]=await Promise.all([
    ...['tv','movie'].map(kind=>tmdbKey()?tmdbFetch(`/search/${kind}`,{query:text,language:korean?'en-US':'ko-KR',include_adult:'false'}).catch(()=>null):null),
    korean?anilistMedia(text,{}).catch(()=>null):null]);
  for(const root of [tv,movie])for(const item of (root?.results||[]).filter(result=>(result.genre_ids||[]).includes(16)).slice(0,2)){const name=item.name||item.title;if(name&&hasHangul(name)!==korean)variants.add(name)}
  if(media?.title?.english)variants.add(media.title.english);
  return [...variants].filter(value=>titleCompareKey(value)!==key).slice(0,30);
}
// Tries each Korean title until a Kairan/Csora post matches.
async function findCommunitySubtitleByTitles(source,titles,episode,options){
  if(!['kairan','csora','anissia'].includes(source))throw new Error('지원하지 않는 자막 소스입니다.');
  if(!Number.isFinite(Number(episode))||Number(episode)<=0)throw new Error('자막 회차가 올바르지 않습니다.');
  titles=[...new Set((Array.isArray(titles)?titles:[]).map(title=>String(title||'').trim()).filter(Boolean))];
  let lastError=null;
  for(const title of titles){try{return {...await (source==='anissia'?findAnissiaSubtitle(title,episode,options):findCommunitySubtitle(source,title,episode,options)),searchTitle:title}}catch(error){lastError=error}}
  throw lastError||new Error('자막 게시물을 찾지 못했습니다.');
}
// Blogger feeds return at most 150 posts per request, so the whole blog is paged in. Like Android the index is
// kept on disk for a day, a failed refresh falls back to the stale copy, and a miss refreshes once (below).
const communityPostCache=new Map();
const communityPostRequests=new Map(),communityPostRetryAt=new Map();
async function communityPosts(blog,{force=false}={}){
  blog=new URL(blog).origin;
  const file=path.join(app.getPath('userData'),`community-${new URL(blog).hostname.split('.')[0]}.json`);
  let cached=communityPostCache.get(blog);if(!cached){try{cached=JSON.parse(fs.readFileSync(file,'utf8'))}catch{cached=null}}
  const age=cached?.posts?.length?Date.now()-cached.time:Infinity;
  if(age<(force?10*60*1000:24*60*60*1000)||cached?.posts?.length&&Date.now()<(communityPostRetryAt.get(blog)||0)){communityPostCache.set(blog,cached);return cached.posts}
  if(communityPostRequests.has(blog))return communityPostRequests.get(blog);
  const work=(async()=>{try{
    const page=start=>providerFetch(`${blog}/feeds/posts/default?alt=json&max-results=150&start-index=${start}`,{json:true,referer:`${blog}/`});
    const first=await page(1),total=Number(first.feed?.openSearch$totalResults?.$t)||0,roots=[first],starts=[];
    for(let start=151;start<=total;start+=150)starts.push(start);
    let next=0,failure=null;
    await Promise.all(Array.from({length:Math.min(3,starts.length)},async()=>{while(next<starts.length&&!failure){const at=next++;try{roots[at+1]=await page(starts[at])}catch(error){failure=error}}}));
    if(failure)throw failure;
    const seen=new Map();for(const entry of roots.flatMap(root=>root?.feed?.entry||[])){const url=(entry.link||[]).find(x=>x.rel==='alternate')?.href||'';if(url&&!seen.has(url))seen.set(url,{title:entry.title?.$t||'',url,html:entry.content?.$t||entry.summary?.$t||''})}
    const posts=[...seen.values()];if(!posts.length||total&&posts.length<total)throw new Error('자막 게시물 목록을 다 받지 못했습니다.');
    const fresh={time:Date.now(),posts};communityPostCache.set(blog,fresh);writeCacheFile(file,JSON.stringify(fresh))
    communityPostRetryAt.delete(blog);
    return posts;
  }catch(error){communityPostRetryAt.set(blog,Date.now()+60000);if(cached?.posts?.length){communityPostCache.set(blog,cached);return cached.posts}throw error}})();
  communityPostRequests.set(blog,work);try{return await work}finally{communityPostRequests.delete(blog)}
}
function communitySeason(text=''){
  // A bare ordinal counts only at the end or before a subtitle: "the 7th Prince" (제7왕자) is not a 7th season, nor one
  // glued to a word ("JMAF23th", the 23rd Japan Media Arts Festival).
  const value=String(text).normalize('NFKC'),m=value.match(/(?:season|시즌)\s*(\d+)|(\d+)\s*기(?![가-힣])|(?<![a-z\d])(\d+)(?:st|nd|rd|th)(?:\s*season\b|(?=\s*(?:$|[~\-(:!])))|[가-힣](\d)(?=\s|$)/i);
  if(m)return Number(m[1]||m[2]||m[3]||m[4]);
  // A roman numeral at the end, or before a subtitle ("클레바테스Ⅱ ~마수왕과 가짜 용사 전승~", "시광대리인 Ⅱ -Link Click Ⅱ-").
  const roman=value.trim().match(/(?:^|\s)(II|III|IV|V|VI)\s*$/i)||value.match(/(?:^|[\s가-힣])(II|III|IV|VI|V)(?=\s*[~\-(:])/);return roman?{II:2,III:3,IV:4,V:5,VI:6}[roman[1].toUpperCase()]:null;
}
// Every season a post title names: some makers keep a series in one post ("… 1기/2기/3기", "클레바테스 1기 … / 2기 …").
// A title naming none is the first season's.
function communitySeasons(text=''){
  const listed=new Set([...String(text).normalize('NFKC').matchAll(/(\d+)\s*기(?![가-힣])/g)].map(m=>Number(m[1])));
  return listed.size>1?listed:new Set([communitySeason(text)??1]);
}
// Provider (English) titles also number a later season with a bare digit or a roman numeral at the end
// ("The Angel Next Door Spoils Me Rotten 2", Re:Anime's "…Rotten2", "Overlord IV"), but "Kaiju No. 8",
// "Part 2" and "Mob Psycho 100" are not seasons.
function titleSeason(text=''){
  // A superscript is part of the name, not a season ("DNA²" would read "DNA2").
  const value=String(text).replace(/[¹²³⁴⁵⁶⁷⁸⁹]/g,'').normalize('NFKC').trim(),season=communitySeason(value);if(season!=null)return season;
  const digit=value.match(/([a-z]+)[!?'’)]*\s*([2-9])$/i);if(digit&&!/^(?:no|vol|part|cour|lv|level|ep|episode|chapter|chapters|act|phase|movie|film|special|specials|ova|oad|recap|arc)$/i.test(digit[1]))return Number(digit[2]);
  if(/◎/.test(value))return 2;
  const roman=value.match(/\s(II|III|IV)$/);return roman?{II:2,III:3,IV:4}[roman[1]]:null;
}
// Korean names from Wikidata (and AniList synonyms) often carry the article's disambiguation ("헌터 × 헌터 (2011년
// 애니메이션)", "봇치 더 록! (애니메이션 1기)", "나 혼자만 레벨업 1화") or belong to another work ("진격의 거인(비디오 게임
// 시리즈)"): the first is cut off, the second dropped.
const NOT_ANIME=/\([^()]*(?:게임|드라마|실사|소설|만화|웹툰|영화 시리즈|음반|노래)[^()]*\)/;
function cleanKoreanTitle(value=''){
  const text=String(value||'').normalize('NFC').trim();if(NOT_ANIME.test(text))return '';
  return text.replace(/\s*\([^()]*(?:애니메이션|애니|TV|\d{4}년)[^()]*\)/g,'').replace(/\s*애니메이션(?:\s*1\s*기)?\s*$/,'').replace(/\s+1\s*기\s*$/,'').replace(/\s+\d+\s*화\s*$/,'').replace(/\s+/g,' ').trim();
}
// A season the Korean name already shows: "2기", "시즌 2", "2nd Season", a roman numeral ("무직전생 Ⅱ"), a closing number.
const hasSeasonMark=ko=>communitySeason(ko)!=null||/[ⅡⅢⅣⅤⅥ]|(?:^|[\s~:])(?:II|III|IV|V|VI)(?=$|[\s~:!])|\d\s*$/.test(String(ko).normalize('NFC'));
// The name shown for a work with an English (provider) title: its Korean name cleaned, a later season's number when the
// name has none ("장송의 프리렌" for Season 2 → "… 2기"; never "1기"), and OVA / 스페셜 for those when the name is the
// series' own ("오늘부터 신령님" for its OVA).
function withSeason(ko,title,type=''){
  if(!ko||hasHangul(title))return ko||'';
  ko=cleanKoreanTitle(ko);if(!ko)return '';
  const season=titleSeason(title);if(season>1&&!hasSeasonMark(ko))ko=`${ko} ${season}기`;
  if(/^(?:OVA|OAD|SPECIAL)$/i.test(type)&&!/OVA|OAD|스페셜|특별/i.test(ko))ko=`${ko} ${/SPECIAL/i.test(type)?'스페셜':'OVA'}`;
  return ko;
}
// The season a subtitle search asks for: the searched (usually Korean) title's own, else the provider title's. A Korean
// title ending with that same number ("마크로스 7" for "Macross 7") names the work, not a season.
function searchSeason(title,originalTitle){
  const own=communitySeason(title);if(own!=null)return own;
  const season=titleSeason(originalTitle);
  return season!=null&&hasHangul(title)&&new RegExp(`(?:^|\\D)${season}\\s*$`).test(String(title).normalize('NFKC'))?null:season;
}
// Posts often drop the "~부제~" part ("무직전생3"), so a distinctive shared prefix of 4+ Hangul counts as a match too.
// Android HangulSimilarityMatcher: edit distance where two syllables differing only in one jamo cost
// 0.3-0.4, so spelling variants ("카구야"/"가구야") still count as the same title.
function hangulEditSimilarity(first,second){
  const clean=value=>String(value).toLowerCase().normalize('NFC').replace(/[^가-힣a-z0-9\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/gu,'');
  const a=[...clean(first)],b=[...clean(second)];if(!a.length||!b.length)return {similarity:0,distance:Infinity};if(a.join('')===b.join(''))return {similarity:1,distance:0};
  const jamo=c=>{const code=c.codePointAt(0)-0xac00;return code>=0&&code<11172?[Math.floor(code/588),Math.floor(code/28)%21,code%28]:null};
  const cost=(x,y)=>{if(x===y)return 0;const p=jamo(x),q=jamo(y);return p&&q?(p[0]!==q[0]?.4:0)+(p[1]!==q[1]?.3:0)+(p[2]!==q[2]?.3:0):1};
  let previous=Array.from({length:b.length+1},(_,i)=>i);
  for(let i=0;i<a.length;i++){const current=[i+1];for(let j=0;j<b.length;j++)current[j+1]=Math.min(previous[j+1]+1,current[j]+1,previous[j]+cost(a[i],b[j]));previous=current}
  return {similarity:Math.max(0,1-previous[b.length]/Math.max(a.length,b.length)),distance:previous[b.length]};
}
// Posts often drop the "~부제~" part ("무직전생3"), so a distinctive shared prefix of 4+ Hangul counts as a match too.
function communityScore(target,candidate){
  const bare=value=>value.replace(/[~〜～][^~〜～]*[~〜～]/g,' ').replace(/\s+/g,' ').trim(),score=Math.max(titleScore(target,candidate),titleScore(bare(target),bare(candidate)));
  const a=titleKey(bare(target)),b=titleKey(bare(candidate)),short=a.length<b.length?a:b,long=short===a?b:a;
  let best=/^[가-힣]{4,}$/.test(short)&&long.startsWith(short)?Math.max(score,.6):score;
  // Edit distance only settles spelling variants of a letter or two ("카구야"/"가구야", "푸른"/"포론"). Long
  // franchise titles differing in one word ("바니걸 선배" / "란도셀걸") also score high as a ratio, so the raw
  // distance is capped too. Korean/English runs are not compared separately (a shared "BanG Dream!" would
  // match every season).
  const variant=value=>value.replace(/카구야/g,'가구야');
  const edit=hangulEditSimilarity(variant(a),variant(b));if(edit.similarity>=.75&&edit.distance<=1.5)best=Math.max(best,edit.similarity);
  return best;
}
// Older Kairan titles end in a bare episode number ("히로아카7 20", "... 12(완)").
const COMMUNITY_TRAILING_EPISODE=/(?<!season|시즌|part|파트|vol\.?|제)\s+(\d{1,3}(?:\.\d+)?)\s*(?:\((?:끝|완|完)\))?\s*(?:자막)?\s*$/i;
function communityPostEpisodes(title=''){const episodes=communityEpisodes(title);if(episodes.any)return episodes;const m=String(title).normalize('NFKC').match(COMMUNITY_TRAILING_EPISODE);return m?communityEpisodes(`${m[1]}화`):episodes}
function communityPostTitle(title=''){return communityTitle(String(title).normalize('NFKC').replace(COMMUNITY_TRAILING_EPISODE,' '))}
function communityTitle(text=''){return String(text).normalize('NFKC').replace(/\d+(?:\.\d+)?\s*(?:화|회|편)?\s*[~∼〜～–—\-,、&/+·・]\s*(?=\d)/g,'').replace(/\d+(?:\.\d+)?\s*(?:화|회|편)|\bep(?:isode)?\s*\.?\s*\d+(?:\.\d+)?|\((?:끝|완|完)\)|작업\s*중|블루레이판|자막/gi,' ').trim()}
// Picks the post's download links for one episode: per-episode posts (Kairan) carry the number in the
// title, series posts (Csora) label each link ("13화", "1 ~ 12화") and add a separate "폰트" link.
// Each link keeps its text (linkInfo): downloadCommunityMatch tries them tier by tier (planCommunityLinks).
function communityLinks(post,episode,{offsets=[],allowOffset=false,season=null}={}){
  const $=cheerio.load(post.html),anchors=[];
  // Old Tistory attachments ("t1.daumcdn.net/cfile/tistory/24309F…") have no extension in the URL; their link text is
  // the file name ("[ohys-raws]No Game No Life 07.smi").
  $('a[href]').each((_,a)=>{const href=absoluteUrl($(a).attr('href'),post.url),label=$(a).text().trim();if((/drive\.google\.com|docs\.google\.com|\.zip(?:$|\?)|\.(?:ass|ssa|srt|vtt|smi)(?:$|\?)/i.test(href)||/\.(?:ass|ssa|srt|vtt|smi|zip|7z|rar)(?:\s*\(?\d+(?:\.\d+)?\s*[KMG]B\)?)?$/i.test(label))&&!anchors.some(x=>x.href===href))anchors.push({href,label})});
  const titleEpisodes=communityPostEpisodes(post.title),plan=number=>planCommunityLinks(post.title,titleEpisodes,anchors,number,{season}),named=found=>found.tiers.some(tier=>tier.some(link=>communityLinkEpisodes(link.label).any));
  let number=episode,found=plan(episode);
  // Later seasons often continue the numbering (2기 = 13~24화) while the player counts from 1: a link named for the
  // continued number, when none is named for the episode itself.
  if(allowOffset&&!titleEpisodes.any&&!named(found))for(const offset of offsets){const next=episode+Number(offset);if(!Number.isFinite(next)||next<=episode)continue;const other=plan(next);if(named(other)){number=next;found=other;break}}
  if(!found.tiers.length)return {links:[],episode:number};
  const linkInfo=[...found.tiers.flatMap((tier,index)=>tier.map(link=>({...link,tier:index}))),...found.fonts.map(link=>({...link,font:true}))];
  // A range, a list or a link without a number: the file inside has to be matched by episode number.
  const bundle=titleEpisodes.ranges.length>0||titleEpisodes.list.length>1||found.tiers.flat().some(link=>{const e=communityLinkEpisodes(link.label);return e.ranges.length>0||e.list.length>1});
  const strict=bundle||!found.tiers[0]?.[0]?.exact;
  return {links:linkInfo.map(link=>link.href),linkInfo,episode:number,strict,bundle};
}
const COMMUNITY_FILE=/\.(ass|ssa|srt|vtt|smi|ttf|otf|ttc)$/i;
function communityFileName(name){return path.basename(String(name).replace(/\\/g,'/')).normalize('NFC').replace(/[^\p{L}\p{N}._ ()\[\]-]/gu,'_')}
// Large Drive files answer with a "virus scan warning" page (always when a foreign Referer is sent);
// its form holds the real download URL.
async function downloadDriveBuffer(url,referer){
  const buffer=await downloadBuffer(url,referer);if(buffer[0]!==0x3c||!/virus scan warning|download-form/i.test(buffer.slice(0,4096).toString('utf8')))return buffer;
  const $=cheerio.load(buffer.toString('utf8')),form=$('form#download-form').first();if(!form.length)return buffer;
  const next=new URL(absoluteUrl(form.attr('action'),url));form.find('input[name]').each((_,input)=>next.searchParams.set($(input).attr('name'),$(input).attr('value')||''));
  return downloadBuffer(next.href,referer);
}
// Unpacks subtitle and font files. Zip names without the UTF-8 flag are CP949 (Korean Windows);
// 7z/RAR go through Windows' bundled bsdtar.
async function extractCommunityArchive(buffer,dir){
  // Several links unpack into one folder: a name already there (from this archive or another) gets a number.
  const files=[],write=(name,data)=>{if(!COMMUNITY_FILE.test(name))return;let out=path.join(dir,communityFileName(name));for(let n=1;fs.existsSync(out);n++)out=path.join(dir,`${n}_${communityFileName(name)}`);fs.writeFileSync(out,data);files.push(out)};
  if(buffer[0]===0x50&&buffer[1]===0x4b){
    const zip=new AdmZip(buffer);let extracted=0;
    for(const entry of zip.getEntries()){if(entry.isDirectory)continue;const size=Number(entry.header?.size||0);extracted+=size;if(size>100*1024*1024||extracted>300*1024*1024)throw new Error('ZIP 자막 크기 제한을 초과했습니다.');
      const name=entry.header?.flags&0x800?entry.entryName:new TextDecoder('euc-kr').decode(entry.rawEntryName);write(name,entry.getData())}
    return files;
  }
  const isSevenZip=buffer.slice(0,6).equals(Buffer.from([0x37,0x7a,0xbc,0xaf,0x27,0x1c])),isRar=buffer.slice(0,4).toString('latin1')==='Rar!';
  // Windows' and macOS's own tar are bsdtar, which reads 7z and RAR; Linux's is GNU tar, so bsdtar (libarchive-tools)
  // is used there when it is installed.
  const bsdtar=process.platform==='darwin'?'/usr/bin/tar':process.platform==='win32'?path.join(process.env.SystemRoot||'C:\\Windows','System32','tar.exe'):findExecutable('bsdtar');
  if(!isSevenZip&&!isRar||!bsdtar)return null;
  const work=fs.mkdtempSync(path.join(app.getPath('temp'),'lilac-sub-')),archive=path.join(work,isRar?'a.rar':'a.7z'),out=path.join(work,'x');
  try{
    fs.writeFileSync(archive,buffer);fs.mkdirSync(out);
    await new Promise((resolve,reject)=>{const child=spawn(bsdtar,['-xf',archive,'-C',out],{windowsHide:true});child.once('error',reject);child.once('close',code=>code===0?resolve():reject(new Error(`tar ${code}`)))});
    // Regular files only: a link in the archive (macOS, Linux) named like a subtitle would be read through to whatever
    // file it points at.
    const walk=folder=>fs.readdirSync(folder,{withFileTypes:true}).flatMap(item=>item.isDirectory()?walk(path.join(folder,item.name)):item.isFile()?[path.join(folder,item.name)]:[]);
    for(const file of walk(out))write(file,fs.readFileSync(file));
    return files;
  }finally{fs.rmSync(work,{recursive:true,force:true})}
}
// UTF-16 files (common for SMI) are read by their byte order mark.
function communitySubtitleExt(buffer){const bom=buffer[0]===0xff&&buffer[1]===0xfe?'utf-16le':buffer[0]===0xfe&&buffer[1]===0xff?'utf-16be':'utf-8',head=new TextDecoder(bom).decode(buffer.subarray(0,8192)).replace(/^\uFEFF/,'');return /^WEBVTT/.test(head)?'.vtt':/\[Script Info\]/i.test(head)?'.ass':/<sami[\s>]/i.test(head)?'.smi':/\d+:\d{2}:\d{2}[,.]\d{3}\s*-->/.test(head)?'.srt':null}
// Posts of one blog ranked for a title and episode (best first).
function rankCommunityPosts(posts,title,episode,originalTitle='',{offsets=[],season:askedSeason=null}={}){
  // fileSeason: the season the title marks, if any. An unmarked title may still be filed under a later season by the
  // maker (시광대리인 영도편 → "Link.Click.S03E01"), so its files are not filtered by season.
  const fileSeason=askedSeason??searchSeason(title,originalTitle),season=fileSeason??1,wanted=communityTitle(title);
  const rank=(list,name,number)=>list.map(post=>({post,score:communityScore(name,communityPostTitle(post.title))})).filter(x=>x.score>=.52) // Android MIN_SIMILARITY
    .map(x=>({...x,season,fileSeason,...communityLinks(x.post,number,{offsets,allowOffset:season>1,season})})).filter(x=>x.links.length)
    // Per-episode links beat bundles of a similarly named post; newer posts come first in the feed.
    .sort((a,b)=>Math.round((b.score-a.score)*20)||Number(Boolean(a.strict))-Number(Boolean(b.strict)));
  const usable=posts.filter(post=>!/작업\s*중|하차/.test(post.title));
  const direct=rank(usable.filter(post=>communitySeasons(communityPostTitle(post.title)).has(season)),wanted,episode);
  if(direct.length||season<2)return direct;
  // Some makers number a later season on from the first ("정반대의 너와 나 15화" is 2기 3화) and drop the season
  // from the title. Such posts are matched under the series name with the previous seasons' episodes added,
  // and only when the number itself appears in the post (a title or a labelled link).
  const base=communityTitle(wanted.replace(/\s*(?:\d+\s*기(?![가-힣])|season\s*\d+|시즌\s*\d+|\d+(?:st|nd|rd|th)\s*season)/gi,' '));
  const unmarked=usable.filter(post=>communitySeason(communityPostTitle(post.title))==null);
  for(const offset of offsets){
    const number=episode+offset,found=rank(unmarked,base,number).filter(x=>x.episode===number&&(communityPostEpisodes(x.post.title).has(number)||!x.strict));
    if(found.length)return found;
  }
  return [];
}
// Episodes of the previous seasons, from AniList's prequel chain (TV series only): the direct prequel alone and
// the whole chain, since makers restart either per franchise or per season.
const prequelEpisodeCache=new Map();
const prequelEpisodeRequests=new Map();
async function previousSeasonEpisodes(anime={},title=''){
  const season=searchSeason(title,anime.title||'')??1;if(season<2)return [];
  let id=Number(anime.anilistId)||null;
  if(!id&&anime.title&&!hasHangul(anime.title))id=(await anilistMedia(anime.title,anime).catch(()=>null))?.id||null;
  if(!id)return [];const cached=prequelEpisodeCache.get(id);if(cached&&Date.now()-cached.time<10*60*1000)return cached.offsets;
  if(prequelEpisodeRequests.has(id))return prequelEpisodeRequests.get(id);
  const work=(async()=>{const counts=[],seen=new Set();let current=id;
  for(let depth=0;depth<8&&current;depth++){
    if(seen.has(current))break;seen.add(current);
    const query=`query($id:Int){Media(id:$id,type:ANIME){relations{edges{relationType node{id format episodes}}}}}`;
    const data=await anilist(query,{id:current});if(!Array.isArray(data?.Media?.relations?.edges))throw new Error('이전 시즌 회차 정보를 읽지 못했습니다.');
    const edges=data.Media.relations.edges;
    const prequel=edges.find(edge=>edge.relationType==='PREQUEL'&&['TV','TV_SHORT','ONA'].includes(edge.node?.format)&&edge.node?.episodes);
    if(!prequel||seen.has(Number(prequel.node.id)))break;const count=Number(prequel.node.episodes);if(!Number.isFinite(count)||count<=0)break;counts.push(count);current=Number(prequel.node.id);
  }
  const offsets=[...new Set([counts[0],counts.reduce((sum,count)=>sum+count,0)].filter(value=>value>0))];
  prequelEpisodeCache.set(id,{time:Date.now(),offsets});if(prequelEpisodeCache.size>128)prequelEpisodeCache.delete(prequelEpisodeCache.keys().next().value);return offsets})();
  prequelEpisodeRequests.set(id,work);try{return await work}finally{prequelEpisodeRequests.delete(id)}
}
async function findCommunitySubtitle(source,title,episode,{originalTitle='',offsets=[]}={}){
  const blog=source==='kairan'?'https://kairan03.blogspot.com':'https://csora556.blogspot.com',label=source==='kairan'?'Kairan':'Csora';
  // A cached index can predate the episode (Csora adds links to existing posts), so a miss refreshes once.
  const attempted=new Set();let lastError;
  for(const force of [false,true]){
    const matches=rankCommunityPosts(await communityPosts(blog,{force}),title,episode,originalTitle,{offsets}).filter(match=>!attempted.has(JSON.stringify([match.post.url,match.links]))).slice(0,5);
    for(const match of matches){attempted.add(JSON.stringify([match.post.url,match.links]));try{return await downloadCommunityMatch(match,source,title,episode)}catch(error){lastError=error}}
  }
  throw lastError||new Error(`${label} 자막 게시물을 찾지 못했습니다.`);
}
// Google Drive folders (drive.google.com/drive/folders/<id>): their public embedded view lists each entry's name and
// id. A maker's folder can be a whole archive ("자막 모음" → 완결 → 2026 → 1분기 → <작품> → files), so it is searched
// breadth first: a folder named like the title, then the newest years and quarters, for at most 40 listings. The
// linked folder's own files are its answer when it has any.
function driveFolderId(url){return String(url).match(/drive\.google\.com\/(?:drive\/(?:u\/\d+\/)?folders\/|embeddedfolderview\?id=)([\w-]+)/)?.[1]||null}
async function driveFolderEntries(id){
  const html=await providerFetch(`https://drive.google.com/embeddedfolderview?id=${encodeURIComponent(id)}`,{referer:'https://drive.google.com/'}),$=cheerio.load(html);
  return $('.flip-entry').map((_,node)=>{const entry=$(node),href=entry.find('a').first().attr('href')||'';return {id:String(entry.attr('id')||'').replace(/^entry-/,''),name:entry.find('.flip-entry-title').first().text().trim(),folder:/\/folders\//.test(href)}}).get().filter(entry=>entry.id&&entry.name);
}
async function driveFolderFiles(id,title){
  const wanted=communityTitle(title),named=entry=>communityScore(wanted,communityTitle(entry.name))>=.52,queue=[{id,depth:0,path:[]}],seen=new Set();
  // Six listings at a time. Folders under numbered ones (years, quarters: where finished series are filed) go first,
  // the newest path first (2026 → 2분기 before 2025 → 4분기), then the rest in the order found.
  const order=(a,b)=>{for(let i=0;i<Math.max(a.path.length,b.path.length);i++){const x=a.path[i]??-1,y=b.path[i]??-1;if(x!==y)return y-x}return a.depth-b.depth};
  for(let listings=0;queue.length&&listings<40;){
    queue.sort(order);
    const batch=queue.splice(0,6).filter(item=>!seen.has(item.id));batch.forEach(item=>seen.add(item.id));listings+=batch.length;
    const listed=await Promise.all(batch.map(item=>driveFolderEntries(item.id).catch(()=>[])));let own=null;
    for(const [index,{depth,match,path}] of batch.entries()){
      const entries=listed[index],files=entries.filter(entry=>!entry.folder),folders=entries.filter(entry=>entry.folder);
      if(files.some(entry=>/\.(?:ass|ssa|srt|vtt|smi|zip|7z|rar)$/i.test(entry.name))&&(depth===0||match))return files;
      const titled=folders.filter(named);if(titled.length&&!own)own=titled.map(entry=>({id:entry.id,depth:depth+1,match:true,path}));
      if(depth<5)queue.push(...folders.filter(entry=>!titled.includes(entry)).map(entry=>({id:entry.id,depth:depth+1,match,path:[...path,Number(entry.name.match(/\d+/)?.[0])||0]})));
    }
    if(own){queue.length=0;queue.push(...own)}
  }
  return [];
}
// Downloads a ranked post's links (Drive, zip/7z/RAR, subtitle files) and picks the episode's file. The links are
// tried a tier at a time (communityLinks: named for the episode, covering it, naming none) until one tier holds the
// episode, so a post's other bundles are not downloaded once its own link has the file; the fonts follow.
async function downloadCommunityMatch(match,source,title,episode){
  const root=path.join(app.getPath('userData'),'subtitles',simpleTitle(title).replace(/\s+/g,'_')||'anime',String(episode));fs.mkdirSync(root,{recursive:true});
  const dir=fs.mkdtempSync(path.join(root,`${source}-`)),candidates=[],subtitle=file=>/\.(ass|ssa|srt|vtt|smi)$/i.test(file);
  const download=async link=>{
    // A Drive folder: only the episode's own file (or archive) in it is downloaded, else its unnumbered archives.
    const folder=driveFolderId(link.href);
    if(folder){
      const entries=await driveFolderFiles(folder,title),picked=pickCommunityFile(entries.map(entry=>({file:entry.id,name:entry.name})),{episode:match.episode,season:match.fileSeason===undefined?match.season:match.fileSeason});
      const targets=picked?[entries.find(entry=>entry.id===picked.file)]:entries.filter(entry=>/\.(?:zip|7z|rar)$/i.test(entry.name)&&communityFileEpisode(entry.name).episode==null).slice(0,2);
      if(picked&&/\.(?:ass|ssa)$/i.test(picked.name))targets.push(...entries.filter(entry=>COMMUNITY_FONT.test(entry.name)));
      const files=[];for(const entry of targets)try{files.push(...await download({href:`https://drive.google.com/file/d/${entry.id}/view`,label:entry.name}))}catch{/* next file */}
      return files;
    }
    const original=link.href,id=driveId(original),url=id?`https://drive.usercontent.google.com/download?id=${encodeURIComponent(id)}&export=download&confirm=t`:original,buffer=await downloadDriveBuffer(url,id?undefined:match.post.url);
    if(buffer.length<16||buffer.length>300*1024*1024)return [];
    const unpacked=await extractCommunityArchive(buffer,dir);if(unpacked)return unpacked.filter(subtitle);
    const ext=communitySubtitleExt(buffer);if(!ext)return [];
    // The file's own name: the server's, the URL's, or the link text when that is a file name (Tistory URLs end in
    // "tfile.smi", so its number would be lost).
    let name=buffer.fileName||'';if(!subtitle(name))try{name=decodeURIComponent(new URL(original).pathname.split('/').pop()||'')}catch{}
    const label=String(link.label||'').replace(/\s*\d+(?:\.\d+)?\s*[KMG]B\s*$/i,'').trim();if((!subtitle(name)||/^t?file\./i.test(name))&&subtitle(label))name=label;
    const base=subtitle(name)&&!/^t?file\./i.test(name)?`raw${candidates.length}_${communityFileName(name).replace(/\.[^.]+$/,'')}`:`${source}_file${candidates.length}`;
    const out=path.join(dir,`${base}${ext}`);fs.writeFileSync(out,buffer);return [out];
  };
  const info=match.linkInfo||match.links.map(href=>({href,label:'',tier:0}));
  const tiers=[...new Set(info.filter(link=>!link.font).map(link=>link.tier))].sort((a,b)=>a-b);
  let selected=null;
  for(const tier of tiers){
    const links=info.filter(link=>!link.font&&link.tier===tier),files=[];
    for(const link of links){try{files.push(...await download(link))}catch{/* Try remaining links. */}}
    candidates.push(...files);
    // Match the episode before preferring ASS and newer revisions; do not substitute another numbered file.
    // Links not named for the episode alone ("통합", a range) never fall back to an arbitrary unnumbered file.
    const exact=links.every(link=>link.exact);
    selected=pickCommunityFile(files.map(file=>({file,name:path.basename(file),size:fs.statSync(file).size})),{episode:match.episode,exact,strict:exact||!match.linkInfo?match.strict:true,bundle:match.bundle,season:match.fileSeason===undefined?match.season:match.fileSeason});
    if(selected)break;
  }
  if(!selected)throw new Error('이 회차에 맞는 자막 파일을 추출하지 못했습니다.');
  for(const link of info.filter(link=>link.font))try{await download(link)}catch{/* The subtitle plays with the fallback font. */}
  return subtitleResult(selected.file,{source,post:match.post.url,postTitle:match.post.title,all:candidates});
}
// Some makers pack their subtitles into the post's image instead of linking a file (WinPNG,
// https://github.com/harnenim/WinPNG). The blog's own viewer decodes the image and converts Jamaker projects (.jmk) to
// ASS / SMI, so the post is opened in a hidden window, its image clicked and the converted files read back. Pages
// without that viewer are left after a few seconds, and a page that does not finish within a minute is given up.
async function winPngEntries(pageUrl){
  const win=new BrowserWindow({show:false,width:1280,height:900,webPreferences:{partition:'persist:lilac-provider',contextIsolation:true,nodeIntegration:false,sandbox:true,backgroundThrottling:false}});
  let timer=null;
  const work=(async()=>{
    await win.loadURL(pageUrl,{userAgent:LINKKF_UA});
    return win.webContents.executeJavaScript(`(async()=>{
      // The viewer answers an image it cannot read with prompt() and alert(), which would open real dialogs.
      window.alert=()=>{};window.prompt=()=>null;window.confirm=()=>false;
      const wait=ms=>new Promise(resolve=>setTimeout(resolve,ms));
      for(let i=0;i<20&&typeof window.downloadZip!=='function';i++)await wait(250);
      if(typeof window.downloadZip!=='function')return [];
      const read=async url=>{try{return url?await (await fetch(url)).text():null}catch{return null}};
      for(const img of document.querySelectorAll('.contents_style img, .tt_article_useless_p_margin img, article img')){
        img.click();let entries=[];
        // Done when every file is listed and none is still being converted.
        for(let i=0;i<60;i++){await wait(500);entries=[...document.querySelectorAll('a[data-href]')];if(entries.length&&!document.querySelector('a.processing'))break}
        if(!entries.length)continue;
        const out=[];
        for(const a of entries){const name=a.download||'';out.push({name,ass:await read(a.getAttribute('data-ass')),smi:await read(a.getAttribute('data-smi')||a.getAttribute('data-cleared')),raw:/\\.(?:ass|ssa|srt|vtt)$/i.test(name)?await read(a.getAttribute('data-href')):null})}
        return out;
      }
      return [];
    })()`,true);
  })();
  work.catch(()=>{/* given up below */});
  try{return await Promise.race([work,new Promise((_,reject)=>{timer=setTimeout(()=>reject(new Error('WinPNG 글을 여는 데 너무 오래 걸립니다.')),60000)})])}
  finally{clearTimeout(timer);if(!win.isDestroyed())win.destroy()}
}
// The episode's file among a WinPNG image's files: extras (textless OP/ED, specials) are left out, ASS is preferred
// over SMI. A file numbered for the episode wins; otherwise the largest script is taken only for a movie (no numbered
// files) or from the episode's own post (matched), never from a post of another episode.
const WINPNG_EXTRA=/non-?telop|\bNC(?:OP|ED)\b|tokuten|\bSP\d|\bPV\b|\bCM\b|menu|preview|trailer/i;
async function winPngSubtitle(pageUrl,title,episode,{matched=false}={}){
  const entries=(await winPngEntries(pageUrl)).filter(entry=>entry.ass||entry.raw||entry.smi);if(!entries.length)return null;
  const root=path.join(app.getPath('userData'),'subtitles',simpleTitle(title).replace(/\s+/g,'_')||'anime',String(episode));fs.mkdirSync(root,{recursive:true});const dir=fs.mkdtempSync(path.join(root,'anissia-winpng-'));
  const files=entries.map((entry,index)=>{
    const ext=entry.ass?'.ass':entry.raw?path.extname(entry.name).toLowerCase():'.smi',out=path.join(dir,`winpng_${index}_${communityFileName(entry.name.replace(/\.[^.]+$/,''))}${ext}`);
    fs.writeFileSync(out,String(entry.ass||entry.raw||entry.smi).replace(/^﻿/,''),'utf8');return {file:out,name:entry.name.replace(/\.[^.]+$/,'')+ext,size:fs.statSync(out).size};
  });
  const selected=selectCommunityFile(files.filter(item=>!WINPNG_EXTRA.test(item.name)),{episode,strict:!matched});
  return selected?subtitleResult(selected.file,{source:'anissia',post:pageUrl,postTitle:title,all:files.map(item=>item.file)}):null;
}
// --- Jimaku (Japanese subtitles, jimaku.cc) ------------------------------------------------------------------------
// Android JimakuSubtitleService: the home page lists every entry with its AniList id (no API key needed) and an entry's
// page its files. The player lists the episode's files and the user picks one (Android JIMAKU_USER_SELECTION_V2).
const JIMAKU_WEB='https://jimaku.cc',JIMAKU_FORMATS={ass:100,ssa:96,srt:90,vtt:86,smi:84,sami:84};
let jimakuIndex={time:0,entries:new Map()},jimakuIndexLoading=null;
// The home page is about 2 MB, so it is read again after six hours, or after ten minutes when an id is missing; lookups
// meanwhile share the one download.
async function jimakuEntryId(anilistId){
  const age=Date.now()-jimakuIndex.time;
  if(age>6*60*60*1000||(!jimakuIndex.entries.has(anilistId)&&age>10*60*1000)){
    jimakuIndexLoading||=(async()=>{
      const $=cheerio.load(await providerFetch(`${JIMAKU_WEB}/`,{referer:`${JIMAKU_WEB}/`})),entries=new Map();
      $('div.entry[data-extra]').each((_,node)=>{let extra=null;try{extra=JSON.parse($(node).attr('data-extra'))}catch{return}const id=Number(extra?.anilist_id),entry=$(node).find('a[href*="/entry/"]').attr('href')?.match(/\/entry\/(\d+)/)?.[1];if(id&&entry&&!entries.has(id))entries.set(id,entry)});
      if(entries.size)jimakuIndex={time:Date.now(),entries};
    })().finally(()=>{jimakuIndexLoading=null});
    await jimakuIndexLoading;
  }
  return jimakuIndex.entries.get(anilistId)||null;
}
async function jimakuFiles(entry){
  const url=`${JIMAKU_WEB}/entry/${entry}`,$=cheerio.load(await providerFetch(url,{referer:`${JIMAKU_WEB}/`})),files=[];
  $('div.entry[data-extra]').each((_,node)=>{
    let extra={};try{extra=JSON.parse($(node).attr('data-extra'))||{}}catch{/* the link below */}
    const name=String(extra.name||$(node).find('a.file-name').text()||'').trim(),href=String(extra.url||$(node).find('a.file-name').attr('href')||'').trim();
    if(name&&href&&JIMAKU_FORMATS[name.split('.').pop().toLowerCase()]&&!files.some(file=>file.name===name))files.push({name,url:absoluteUrl(href,url),size:Number(extra.size)||0,entry:String(entry)});
  });
  return files;
}
// Android JimakuSubtitleService.scoreEpisodeFiles: SxxEyy beats Eyy beats a bare number; a range ("01-12") holds the
// episodes it names.
function jimakuEpisodeScore(name,episode){
  const lower=name.toLowerCase(),n=String(Number(episode));
  const range=lower.match(/(?:s\d{1,2}e)0*(\d{1,3})\s*[-~〜–—]\s*(?:s\d{1,2}e)?0*(\d{1,3})/)||lower.match(/(?:^|[^a-z0-9])(?:e|ep|episode)?0*(\d{1,3})\s*[-~〜–—]\s*(?:e|ep|episode)?0*(\d{1,3})(?:$|[^0-9])/);
  if(range&&Number(range[1])<Number(range[2]))return episode>=Number(range[1])&&episode<=Number(range[2])?45:0;
  if(new RegExp(`(?:^|[^a-z0-9])s\\d{1,2}e0*${n}(?:[^0-9]|$)`).test(lower))return 65;
  if(new RegExp(`(?:^|[^a-z0-9])(?:ep|episode|e)0*${n}(?:[^0-9]|$)`).test(lower))return 58;
  if(new RegExp(`(?:^|[^a-z0-9])0*${n}\\s*(?:화|회|편|話)`).test(lower))return 55;
  return new RegExp(`(?:^|[^a-z0-9])0*${n}(?:[^a-z0-9]|$)`).test(lower)?50:0;
}
async function jimakuAnilistId(anime={}){
  const id=Number(anime.anilistId)||null;if(id)return id;
  return anime.title&&!hasHangul(anime.title)?(await anilistMedia(anime.title,anime).catch(()=>null))?.id||null:null;
}
// How much a file name looks like one of the same release as another episode's: the same words once the numbers are
// set aside (episode, CRC), the same group in brackets and the same format. 0.8 or more: the same release (a file
// named after its episode's title, 呪術廻戦.S01E01.両面宿儺.WEBRip.Netflix…, still is).
function jimakuRelease(name){const lower=String(name||'').toLowerCase();return {ext:lower.split('.').pop(),group:(lower.match(/^\s*[[【(]([^\]】)]+)[\]】)]/)||[])[1]||'',words:new Set(lower.replace(/\.[^.]+$/,'').replace(/\d+/g,'#').split(/[^\p{L}\p{N}#]+/u).filter(Boolean))}}
function jimakuLikeness(a,b){const x=jimakuRelease(a),y=jimakuRelease(b),shared=[...x.words].filter(word=>y.words.has(word)).length,all=new Set([...x.words,...y.words]).size||1;return shared/all+(x.group&&x.group===y.group?.5:0)+(x.ext===y.ext?.2:0)}
// The episode's files, best first (ASS over SRT, furigana / .ja ASS a little ahead, the season's own files ahead). A
// movie's entry has no numbered files, so all of them are listed. preferred: the file picked for another episode of the
// series, whose release goes first when this episode has it.
async function jimakuEpisodeFiles(anime,episode,preferred=''){
  const anilistId=await jimakuAnilistId(anime);if(!anilistId)throw new Error('AniList 작품을 찾지 못해 Jimaku를 검색할 수 없습니다.');
  const entry=await jimakuEntryId(anilistId);if(!entry)throw new Error('Jimaku에 이 작품의 자막이 없습니다.');
  const files=await jimakuFiles(entry),season=titleSeason(anime.title||'');
  const quality=name=>{const lower=name.toLowerCase(),ext=lower.split('.').pop(),ass=/^(?:ass|ssa)$/.test(ext);return JIMAKU_FORMATS[ext]+(ass?(lower.includes('furigana')?8:lower.includes('.ja')?6:3):lower.includes('.ja')?2:0)+(season>1&&new RegExp(`(?:^|[^a-z0-9])s0*${season}(?:e|[-_ ])`).test(lower)?12:0)};
  const movie=Number(episode)===1&&!files.some(file=>jimakuEpisodeScore(file.name,2)>0);
  const list=files.map(file=>({...file,anilistId,score:movie?1:jimakuEpisodeScore(file.name,Number(episode))})).filter(file=>file.score>0)
    .sort((a,b)=>(b.score+quality(b.name))-(a.score+quality(a.name))||b.size-a.size||a.name.localeCompare(b.name));
  if(!preferred)return list;
  const same=list.map(file=>({file,likeness:jimakuLikeness(file.name,preferred)})).filter(item=>item.likeness>=.8).sort((a,b)=>b.likeness-a.likeness)[0]?.file;
  return same?[same,...list.filter(file=>file!==same)]:list;
}
// Subtitles are kept as UTF-8: UTF-16 by its byte order mark, otherwise UTF-8 when it decodes cleanly, else Shift_JIS.
function japaneseSubtitleText(buffer){
  if(buffer[0]===0xff&&buffer[1]===0xfe)return new TextDecoder('utf-16le').decode(buffer);
  if(buffer[0]===0xfe&&buffer[1]===0xff)return new TextDecoder('utf-16be').decode(buffer);
  try{return new TextDecoder('utf-8',{fatal:true}).decode(buffer)}catch{return new TextDecoder('shift_jis').decode(buffer)}
}
async function jimakuDownload(file,anime,episode){
  if(!/^https:\/\/jimaku\.cc\/entry\/\d+\/download\//.test(String(file?.url||'')))throw new Error('Jimaku 파일 주소가 아닙니다.');
  const text=japaneseSubtitleText(await downloadBuffer(file.url,`${JIMAKU_WEB}/entry/${file.entry}`)).replace(/^\uFEFF/,'');
  const ext=communitySubtitleExt(Buffer.from(text.slice(0,8192),'utf8'))||path.extname(file.name).toLowerCase();
  const dir=path.join(app.getPath('userData'),'subtitles','jimaku',String(Number(file.anilistId)||simpleTitle(anime?.title||'').replace(/\s+/g,'_')||'anime'),String(Number(episode)||1));fs.mkdirSync(dir,{recursive:true});
  const out=path.join(dir,`${communityFileName(file.name).replace(/\.[^.]+$/,'')}${ext}`);fs.writeFileSync(out,text,'utf8');
  return subtitleResult(out,{source:'jimaku',label:'Jimaku 자막',name:file.name});
}
// The work a translation is for: its provider title next to the Korean one, its genres and story, and its main
// characters (AniList: names split into given and family name, gender), so names are spelled the same way in every
// line and who says what to whom can be told.
const anilistStoryCache=new Map();
async function anilistStory(anilistId){
  const id=Number(anilistId);if(!id)return null;if(anilistStoryCache.has(id))return anilistStoryCache.get(id);
  const query='query($id:Int){Media(id:$id,type:ANIME){genres description(asHtml:false) characters(perPage:25,sort:[ROLE,RELEVANCE]){nodes{name{full native first last} gender}}}}';
  const media=(await anilist(query,{id}).catch(()=>null))?.Media;if(!media)return null;
  const characters=(media.characters?.nodes||[]).map(node=>({name:String(node?.name?.full||''),native:String(node?.name?.native||''),first:String(node?.name?.first||''),last:String(node?.name?.last||''),gender:String(node?.gender||'')})).filter(item=>item.name||item.native);
  const synopsis=String(media.description||'').replace(/<[^>]*>/g,' ').replace(/\(Source:[^)]*\)/gi,' ').replace(/\s+/g,' ').trim().slice(0,700);
  const value={characters,genres:Array.isArray(media.genres)?media.genres:[],synopsis};anilistStoryCache.set(id,value);return value;
}
// --- 작품 정보 더 보기 (the detail page's extras) -------------------------------------------------------------------
// What AniList and MyAnimeList know of a work beyond the source's own page, in one AniList request and one to Jikan
// (MAL): when the next episode airs, its trailer, main characters with their Japanese voices, related works (the
// sources other than RE:Anime, Miruro and Linkkf list none), works people recommend with it, its tags and official
// sites, and the names of its opening and ending songs (MAL). The entry is the one the work's ids name, else the one
// found by its original title and year (as for the other sites' subtitle tracks); null when there is none.
// Kept for half an hour; a lookup that failed is not kept.
const EXTRAS_QUERY='query($id:Int,$mal:Int){Media(id:$id,idMal:$mal,type:ANIME){id idMal siteUrl status episodes title{romaji english native} nextAiringEpisode{episode airingAt} trailer{id site} tags{name rank isMediaSpoiler isGeneralSpoiler} characters(perPage:12,sort:[ROLE,RELEVANCE,ID]){edges{role node{name{full native} image{medium}} voiceActors(language:JAPANESE,sort:[RELEVANCE,ID]){name{full native}}}} relations{edges{relationType node{id idMal type format seasonYear averageScore title{romaji english native} coverImage{large}}}} recommendations(perPage:12,sort:[RATING_DESC]){nodes{mediaRecommendation{id idMal type format seasonYear averageScore title{romaji english native} coverImage{large}}}} externalLinks{site url type language}}}';
const extrasCache=new Map();
function extrasEntry(node,extra={}){
  if(!node||node.type!=='ANIME'||!Number(node.id))return null;
  const title=node.title||{},name=String(title.english||title.romaji||title.native||'').trim();if(!name)return null;
  const image=String(node.coverImage?.large||'');
  return {anilistId:Number(node.id),malId:Number(node.idMal)||null,title:name,romaji:String(title.romaji||''),title_japanese:String(title.native||''),image:/^https:\/\//i.test(image)?image:'',year:Number(node.seasonYear)||'',type:String(node.format||''),score:Number(node.averageScore)?Number(node.averageScore)/10:null,...extra};
}
// MAL writes a song as '1: "Guren no Yumiya" by Linked Horizon (eps 1-13)': kept as written, without the leading number.
async function malThemes(malId){
  if(!malId)return null;
  const data=(await api(`/anime/${malId}/themes`).catch(()=>null))?.data;if(!data)return null;
  const list=value=>(Array.isArray(value)?value:[]).map(text=>String(text||'').replace(/^\s*\d+\s*:\s*/,'').trim()).filter(Boolean).slice(0,12);
  return {openings:list(data.openings),endings:list(data.endings)};
}
async function loadAnimeExtras(anime={}){
  let anilistId=Number(anime.anilistId)||null;const malId=Number(anime.malId||(/^\d+$/.test(String(anime.mal_id??''))?anime.mal_id:''))||null;
  // 애니24's and 링크애니's own id comes from a looser lookup: the entry is checked by the original title (anilistEntry).
  if(!anilistId&&!malId||!['reanime','miruro','linkkf'].includes(anime.provider)&&!malId)anilistId=(await crossSiteTracks.anilistEntry(anime))?.id||null;
  if(!anilistId&&!malId)return null;
  const media=(await anilist(EXTRAS_QUERY,anilistId?{id:anilistId}:{mal:malId}))?.Media;if(!media)return null;
  // The songs are waited for 5 s at most: a slow MAL does not hold back what AniList gave.
  let timer=null;const themes=await Promise.race([malThemes(Number(media.idMal)||malId),new Promise(resolve=>{timer=setTimeout(resolve,5000,null)})]).finally(()=>clearTimeout(timer));
  const trailerId=String(media.trailer?.id||'').trim(),airing=media.nextAiringEpisode;
  const characters=(media.characters?.edges||[]).map(edge=>{const voice=(edge.voiceActors||[])[0],image=String(edge.node?.image?.medium||'');return {name:String(edge.node?.name?.full||'').trim(),native:String(edge.node?.name?.native||'').trim(),image:/^https:\/\//i.test(image)?image:'',role:String(edge.role||''),voice:String(voice?.name?.full||'').trim(),voiceNative:String(voice?.name?.native||'').trim()}}).filter(item=>item.name||item.native);
  const unique=list=>list.filter(Boolean).filter((item,index,all)=>all.findIndex(other=>other.anilistId===item.anilistId)===index);
  return {anilistId:Number(media.id),malId:Number(media.idMal)||null,url:/^https:\/\/anilist\.co\//.test(String(media.siteUrl||''))?media.siteUrl:'',
    nextAiring:Number(airing?.airingAt)>0&&Number(airing?.episode)>0?{episode:Number(airing.episode),at:Number(airing.airingAt)*1000}:null,
    trailer:/^youtube$/i.test(String(media.trailer?.site||''))&&/^[\w-]{6,20}$/.test(trailerId)?`https://www.youtube.com/watch?v=${trailerId}`:'',
    characters,
    relations:unique((media.relations?.edges||[]).map(edge=>extrasEntry(edge.node,{relationType:String(edge.relationType||'')}))).slice(0,24),
    recommendations:unique((media.recommendations?.nodes||[]).map(node=>extrasEntry(node.mediaRecommendation))).filter(item=>item.anilistId!==Number(media.id)),
    tags:(media.tags||[]).filter(tag=>!tag.isMediaSpoiler&&!tag.isGeneralSpoiler&&Number(tag.rank)>=60).map(tag=>String(tag.name||'')).filter(Boolean).slice(0,12),
    links:(media.externalLinks||[]).filter(link=>/^https:\/\//i.test(String(link.url||''))&&['INFO','STREAMING'].includes(link.type)).map(link=>({site:String(link.site||''),url:String(link.url),language:String(link.language||'')})).filter(link=>link.site).slice(0,10),
    themes};
}
function animeExtras(anime={}){
  const key=`${anime.provider||'jikan'}:${anime.id??anime.mal_id}:${anime.anilistId||''}:${anime.title_japanese?'ja':''}`,kept=extrasCache.get(key);
  if(kept&&Date.now()-kept.at<30*60000)return kept.promise;
  const promise=loadAnimeExtras(anime);extrasCache.set(key,{at:Date.now(),promise});
  promise.catch(()=>{if(extrasCache.get(key)?.promise===promise)extrasCache.delete(key)});
  if(extrasCache.size>200)extrasCache.delete(extrasCache.keys().next().value);
  return promise;
}
async function translationContext(anime={},title=''){
  const anilistId=await jimakuAnilistId(anime||{}).catch(()=>null),media=anilistId?await anilistStory(anilistId).catch(()=>null):null;
  return {originalTitle:anime?.title&&anime.title!==title?String(anime.title):'',characters:media?.characters||[],genres:media?.genres||[],synopsis:media?.synopsis||''};
}
const ANISSIA_API='https://api.anissia.net';
// Online subtitle sources in their default search order.
const COMMUNITY_SOURCES=['kairan','csora','anissia'];
// The saved subtitle sources a download counts as Korean (as download-manager's KOREAN_SOURCES).
const DOWNLOAD_KOREAN_SOURCES=[...COMMUNITY_SOURCES,'gemini','linkkf','user'];
function communitySubtitleLabel(source,result={}){return source==='anissia'?`Anissia${result.maker?` · ${result.maker}`:''} 자막`:`${source==='kairan'?'Kairan':'Csora'} 자막`}
const anissiaResponseCache=new Map(),anissiaRequests=new Map();
async function anissiaFetch(pathname){
  const cached=anissiaResponseCache.get(pathname);if(cached&&Date.now()-cached.time<60000)return cached.data;
  if(anissiaRequests.has(pathname))return anissiaRequests.get(pathname);
  const work=(async()=>{
    const response=await fetch(`${ANISSIA_API}${pathname}`,{signal:AbortSignal.timeout(20000),headers:{Accept:'application/json','User-Agent':'LilacAnime/1.0'}});
    if(!response.ok)throw new Error(`Anissia HTTP ${response.status}`);
    const root=await response.json();if(root?.code&&root.code!=='ok')throw new Error(`Anissia ${root.code}`);
    if(root?.data==null)throw new Error('Anissia 응답을 읽지 못했습니다.');
    anissiaResponseCache.set(pathname,{time:Date.now(),data:root.data});if(anissiaResponseCache.size>256)anissiaResponseCache.delete(anissiaResponseCache.keys().next().value);
    return root.data;
  })();
  anissiaRequests.set(pathname,work);try{return await work}finally{anissiaRequests.delete(pathname)}
}
// The Anissia entry for a Korean title, with the season required to match ("2기", "Season 3").
async function anissiaAnime(title,originalTitle=''){
  const season=searchSeason(title,originalTitle)??1,wanted=communityTitle(title);
  // Subtitles (~…~, -Link Click-) and season marks go: Anissia keeps "Ⅱ" as typed, and the title read here has it
  // as "II", which its search does not find. The season is checked on the results instead.
  const bare=wanted.replace(/[~〜～][^~〜～]*[~〜～]/g,' ').replace(/(?:^|\s)-[^-]+-(?=\s|$)/g,' ').replace(/(?<=[가-힣\s])(?:II|III|IV|VI|V)(?=\s|$)/g,' ')
    .replace(/\s*(?:\d+\s*기|season\s*\d+|시즌\s*\d+)\s*$/i,'').replace(/\s+/g,' ').trim();
  // Anissia's search misses titles typed with their punctuation ("명탐정 프리큐어!").
  const plain=bare.replace(/[!?！？.,:;·'"“”‘’♡♥☆★]+/g,' ').replace(/\s+/g,' ').trim();
  const queries=[...new Set([bare,plain,plain.split(' ').slice(0,2).join(' '),plain.split(' ')[0]])].filter(query=>query.length>=2);
  const seen=new Map();let best=null,lastError=null,answered=false;
  for(const query of queries){
    for(let page=0;page<3;page++){
      let result;try{result=await anissiaFetch(`/anime/list/${page}?q=${encodeURIComponent(query)}`);if(!Array.isArray(result?.content))throw new Error('Anissia 검색 응답을 읽지 못했습니다.');answered=true}catch(error){lastError=error;break}
      for(const item of result.content)seen.set(item.animeNo,item);
      // Anissia also names a later season with a bare digit ("이세계 유유자적 농가 2"); in a blog post's title such a
      // digit is the episode, so this is read for Anissia's own titles only.
      best=[...seen.values()].filter(item=>(communitySeason(item.subject)??(Number(String(item.subject).match(/[가-힣]\s+([2-9])$/)?.[1])||1))===season).map(item=>({item,score:communityScore(wanted,item.subject)})).filter(x=>x.score>=.52).sort((a,b)=>b.score-a.score)[0];
      if(best?.score>=.98)return best.item;
      if(result.last===true||page+1>=Number(result.totalPages||1)||!result.content.length)break;
    }
  }
  if(!answered&&lastError)throw lastError;
  return best?.item||null;
}
// Tistory: the RSS feed carries the latest posts; the blog search finds older ones. Post pages are fetched
// only for the few candidates whose title matches, since attachments are not in the listing.
async function tistoryPosts(origin,subject,extraQueries=[]){
  const posts=new Map(),add=(url,title)=>{url=absoluteUrl(url,origin);title=String(title||'').replace(/\s+/g,' ').trim();if(url&&title&&!posts.has(url))posts.set(url,{url,title})};
  try{
    // Tistory answers 406 to an HTML-only Accept header.
    const response=await fetch(`${origin}/rss`,{signal:AbortSignal.timeout(20000),headers:{'User-Agent':LINKKF_UA,Accept:'application/rss+xml,application/xml;q=0.9,*/*;q=0.8',Referer:`${origin}/`}});
    if(response.ok){const $=cheerio.load(await response.text(),{xmlMode:true});$('item').each((_,item)=>add($(item).find('link').first().text(),$(item).find('title').first().text()))}
  }catch{/* search below */}
  // Posts of a later season often omit "2기", so the series name is searched as well.
  const series=subject.replace(/\s*(?:\d+\s*기(?![가-힣])|season\s*\d+|시즌\s*\d+)\s*$/i,'').trim();
  // Posts are linked by number ("/123", "/entry/123") or, on newer blogs, by title ("/entry/환생했는데-…-2기-4화-자막").
  const categories=new Map(),wanted=[subject,series].map(communityTitle);
  for(const query of [...new Set([subject,series,...extraQueries])].filter(Boolean))try{
    const html=await providerFetch(`${origin}/search/${encodeURIComponent(query)}`,{referer:`${origin}/`}),$=cheerio.load(html);
    $('a[href]').each((_,a)=>{const href=$(a).attr('href')||'';if(/^(?:https?:\/\/[^/]+)?\/(?:entry\/(?!post\b)[^/?#]+|\d+)$/.test(href)){
      // Result cards repeat the title in their excerpt; keep the text up to the first episode number.
      const text=$(a).text().replace(/\s+/g,' ').trim(),cut=text.match(/^.*?\d+\s*(?:화|회|편)(?:\s*\((?:끝|완|完)\)|\s*-끝-)?/)?.[0]||text.slice(0,80);add(href,cut)}});
    // Some skins draw search results in the page's script, so the HTML has none; their sidebar still links the
    // show's category ("2025년 3분기 자막/환생했는데 … 2기"), whose page lists every post.
    $('a[href*="/category/"]').each((_,a)=>{
      let name='';try{name=decodeURIComponent(($(a).attr('href')||'').split('/category/')[1]||'').split('/').pop().split('?')[0]}catch{return}
      const score=Math.max(...wanted.map(title=>communityScore(title,communityTitle(name))));
      if(score>=.52){const href=absoluteUrl($(a).attr('href').split('?')[0],origin);if((categories.get(href)??0)<score)categories.set(href,score)}
    });
  }catch{/* RSS only */}
  for(const [href] of [...categories].sort((a,b)=>b[1]-a[1]).slice(0,2))for(let page=1;page<=3;page++)try{
    const before=posts.size;tistoryListedPosts(await providerFetch(page>1?`${href}?page=${page}`:href,{referer:`${origin}/`})).forEach(([url,title])=>add(url,title));
    if(posts.size===before)break;
  }catch{break}
  return [...posts.values()];
}
// The posts a Tistory list page names in its structured data (schema.org ItemList), which every skin writes.
function tistoryListedPosts(html){
  const $=cheerio.load(html),found=[];
  const walk=value=>{if(Array.isArray(value))value.forEach(walk);else if(value&&typeof value==='object'){if(value['@type']==='ListItem'&&value.item){const url=value.item['@id']||value.item.url;if(url&&value.item.name)found.push([String(url),String(value.item.name)])}Object.values(value).forEach(walk)}};
  $('script[type="application/ld+json"]').each((_,script)=>{try{walk(JSON.parse($(script).html()||''))}catch{/* not JSON */}});
  return found;
}
// A maker's own name for the anime: the linked post's title without episode numbers or marks, when it is not
// simply the official title.
function anissiaNickname(pageTitle,subject){
  const title=String(pageTitle||''),head=title.match(/^(.*?\S)\s*\d+\s*(?:화|회|편)/)?.[1];
  const name=(head||title).replace(/\d+\s*(?:화|회|편)?|\((?:끝|완|完)\)|完|자막|-끝-/g,' ').replace(/\s+/g,' ').trim();
  return name.length>=2&&communityScore(communityTitle(subject),name)<.52?name:'';
}
async function anissiaLinkedPost(url,subject,origin){
  try{
    const html=await providerFetch(url,{referer:`${origin}/`}),$=cheerio.load(html);
    const pageTitle=($('meta[property="og:title"]').attr('content')||$('title').first().text()||'').replace(/\s*[-|:]\s*[^-|:]*$/,'').trim();
    return {url,title:`${subject} ${pageTitle}`.trim(),pageTitle,html};
  }catch{return null}
}
// Naver blogs: a post page lists its attachments in aPostFiles, and the mobile API lists and searches posts.
function naverBlogRef(url){
  try{
    const u=new URL(url);if(!/^(?:m\.)?blog\.naver\.com$/i.test(u.hostname))return null;
    const parts=u.pathname.split('/').filter(Boolean),blogId=u.searchParams.get('blogId')||(/\.naver$/i.test(parts[0]||'')?'':parts[0]||'');
    return blogId?{blogId,logNo:u.searchParams.get('logNo')||(/^\d+$/.test(parts[1]||'')?parts[1]:'')}:null;
  }catch{return null}
}
async function naverPost(blogId,logNo){
  const url=`https://blog.naver.com/PostView.naver?blogId=${encodeURIComponent(blogId)}&logNo=${encodeURIComponent(logNo)}`;
  const page=await providerFetch(url,{referer:`https://blog.naver.com/${blogId}`}),escape=value=>String(value||'').replace(/[&<>"]/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]));
  const files=[...page.matchAll(/aPostFiles\[\d+\] = JSON\.parse\('(.*?)'\.replace/g)].flatMap(x=>{try{return JSON.parse(x[1].replace(/\\'/g,''))}catch{return []}});
  const pageTitle=cheerio.load(page)('title').first().text().replace(/\s*:\s*네이버\s*블로그\s*$/,'').trim();
  // The attachments become plain links, so the post is matched like any other blog post.
  return {url,pageTitle,html:files.filter(file=>file?.encodedAttachFileUrl).map(file=>`<a href="${escape(file.encodedAttachFileUrl)}">${escape(file.encodedAttachFileName)}</a>`).join('')};
}
async function naverPosts(blogId,subject,extraQueries=[]){
  const posts=new Map(),api=pathname=>providerFetch(`https://m.blog.naver.com/api/blogs/${encodeURIComponent(blogId)}${pathname}`,{json:true,referer:`https://m.blog.naver.com/${blogId}`});
  const add=item=>{const logNo=String(item?.logNo||''),title=cheerio.load(`<p>${item?.title||item?.titleWithInspectMessage||''}</p>`)('p').text().replace(/\s+/g,' ').trim();if(logNo&&title&&!posts.has(logNo))posts.set(logNo,{url:`https://blog.naver.com/PostView.naver?blogId=${encodeURIComponent(blogId)}&logNo=${logNo}`,logNo,title})};
  try{((await api('/post-list?categoryNo=0&itemCount=30&page=1'))?.result?.items||[]).forEach(add)}catch{/* search below */}
  const series=subject.replace(/\s*(?:\d+\s*기(?![가-힣])|season\s*\d+|시즌\s*\d+)\s*$/i,'').trim();
  for(const query of [...new Set([subject,series,...extraQueries])].filter(Boolean)){
    for(let page=1;page<=4;page++){
      try{const result=(await api(`/search/post?query=${encodeURIComponent(query)}&page=${page}`))?.result,list=result?.list||[];list.forEach(add);if(!list.length||page*list.length>=Number(result?.totalCount||0))break}catch{break}
    }
  }
  return [...posts.values()];
}
// Makers whose blogs can be read: Blogger, Tistory and Naver. Kairan/Csora have their own sources.
function anissiaMakerSupport(website){
  let host='';try{host=new URL(website).hostname}catch{return 'invalid'}
  if(/^(?:kairan03|csora556)\.blogspot\.com$/i.test(host))return 'own-source';
  return /\.blogspot\.com$|\.tistory\.com$|^(?:m\.)?blog\.naver\.com$/i.test(host)?'ok':'unsupported';
}
async function anissiaMakers(title,originalTitle=''){
  const anime=await anissiaAnime(title,originalTitle);if(!anime)return null;
  const captions=((await anissiaFetch(`/anime/caption/animeNo/${anime.animeNo}`))||[]).filter(item=>/^https?:\/\//i.test(item.website||'')).sort((a,b)=>String(b.updDt).localeCompare(String(a.updDt)));
  return {anime,captions};
}
async function findAnissiaSubtitle(title,episode,{originalTitle='',offsets=[],maker=''}={}){
  const found=await anissiaMakers(title,originalTitle);if(!found)throw new Error('Anissia에서 작품을 찾지 못했습니다.');
  // A maker picked in the player is the only one tried.
  const anime=found.anime,captions=maker?found.captions.filter(item=>item.name===maker):found.captions;
  // The season asked for, from the title or Anissia's own ("이세계 유유자적 농가 2"): posts are ranked under either name,
  // and the Anissia one may not show it the way a post title would.
  const askedSeason=searchSeason(title,originalTitle)??communitySeason(anime.subject)??(Number(String(anime.subject).match(/[가-힣]\s+([2-9])$/)?.[1])||null);
  for(const caption of captions){
    let origin;try{origin=new URL(caption.website).origin}catch{continue}
    const host=new URL(origin).hostname;
    // Kairan and Csora have their own sources.
    if(/^(?:kairan03|csora556)\.blogspot\.com$/i.test(host))continue;
    try{
      let matches=[];
      // A maker whose page is a Google Drive folder (수퍼소닉EX): the folder itself is the post, its files are picked by
      // episode number (downloadCommunityMatch lists it). It was passed over before, as neither a blog nor Naver.
      if(driveFolderId(caption.website)){
        const match={post:{title:anime.subject,url:caption.website,html:''},links:[caption.website],linkInfo:[{href:caption.website,label:'',tier:0}],episode,strict:true,bundle:true,season:askedSeason??1,fileSeason:askedSeason};
        try{const result=await downloadCommunityMatch(match,'anissia',anime.subject,episode);return {...result,maker:caption.name,anissiaTitle:anime.subject}}catch{continue}
      }
      // The post Anissia links belongs to this anime even when the maker spells the title differently
      // ("후리렌 1기(完)" for 장송의 프리렌), so it is ranked under the Anissia title.
      const naver=naverBlogRef(caption.website);
      let linked=naver?(naver.logNo?await naverPost(naver.blogId,naver.logNo).then(post=>({...post,title:`${anime.subject} ${post.pageTitle}`.trim()})).catch(()=>null):null):await anissiaLinkedPost(caption.website,anime.subject,origin);
      const linkedTitle=communityPostTitle(linked?.pageTitle||''),wrongLinkedSeason=communitySeason(linkedTitle)!=null&&!communitySeasons(linkedTitle).has(askedSeason??1);if(wrongLinkedSeason)linked=null;
      if(/\.blogspot\.com$/i.test(host)){
        const posts=[...await communityPosts(origin),...(linked?[linked]:[])];
        for(const name of [anime.subject,title])if(!matches.length)matches=rankCommunityPosts(posts,name,episode,originalTitle,{offsets,season:askedSeason});
        if(!matches.length){const refreshed=[...await communityPosts(origin,{force:true}),...(linked?[linked]:[])];for(const name of [anime.subject,title])if(!matches.length)matches=rankCommunityPosts(refreshed,name,episode,originalTitle,{offsets,season:askedSeason})}
      }else if(/\.tistory\.com$/i.test(host)||naver){
        // Some makers use their own short name ("츠레카노 12"); the post Anissia links gives it away, so it is
        // searched too and its posts count as this anime's.
        const nickname=anissiaNickname(linked?.pageTitle||'',anime.subject);
        const nicknameEpisode=title=>{const at=title.indexOf(nickname),number=at<0?null:title.slice(at+nickname.length).match(/^\s*(\d{1,3})(?!\d)/)?.[1];return number?`${anime.subject} ${Number(number)}화`:null};
        const nicknames=nickname?[...new Set([nickname,nickname.replace(/\([^)]*\)/g,' ').replace(/\s+/g,' ').trim()])].filter(Boolean):[];
        const listed=(naver?await naverPosts(naver.blogId,anime.subject,nicknames):await tistoryPosts(origin,anime.subject,nicknames)).map(post=>{const renamed=nickname&&post.title.includes(nickname)&&communityScore(communityTitle(anime.subject),communityPostTitle(post.title))<.52?nicknameEpisode(post.title):null;return renamed?{...post,title:renamed}:post}),season=askedSeason??1;
        // The season's own number, or a continued one on posts without a season ("15화" for 2기 3화).
        const numbered=post=>{const postSeason=communitySeason(communityPostTitle(post.title)),episodes=communityPostEpisodes(post.title);return (communitySeasons(communityPostTitle(post.title)).has(season)&&episodes.has(episode))||(season>1&&postSeason==null&&offsets.some(offset=>episodes.has(episode+offset)))};
        const base=value=>communityTitle(value).replace(/\s*(?:\d+\s*기|season\s*\d+|시즌\s*\d+)\s*$/i,'');
        const likely=listed.filter(post=>numbered(post)&&Math.max(communityScore(base(anime.subject),communityPostTitle(post.title)),communityScore(base(title),communityPostTitle(post.title)))>=.52).slice(0,4);
        await Promise.all(likely.map(async post=>{try{post.html=naver?(await naverPost(naver.blogId,post.logNo)).html:await providerFetch(post.url,{referer:`${origin}/`})}catch{post.html=''}}));
        const posts=[...likely.filter(post=>post.html),...(linked&&!likely.some(post=>post.url===linked.url)?[linked]:[])];
        for(const name of [anime.subject,title])if(!matches.length)matches=rankCommunityPosts(posts,name,episode,originalTitle,{offsets,season:askedSeason});
        // No download link: the files may be packed into the post's image (WinPNG). The episode's own posts first,
        // then the one Anissia links.
        if(!matches.length&&/\.tistory\.com$/i.test(host)){
          const episodePosts=new Set(likely.map(post=>post.url));
          for(const url of [...new Set([...episodePosts,linked?.url||(!wrongLinkedSeason&&caption.website)].filter(Boolean))].slice(0,3)){
            const result=await winPngSubtitle(url,anime.subject,episode,{matched:episodePosts.has(url)}).catch(()=>null);
            if(result)return {...result,maker:caption.name,anissiaTitle:anime.subject};
          }
        }
      }
      for(const match of matches.slice(0,5)){try{const result=await downloadCommunityMatch(match,'anissia',anime.subject,episode);return {...result,maker:caption.name,anissiaTitle:anime.subject}}catch{/* next ranked post of this maker */}}
    }catch{/* next maker */}
  }
  throw new Error('Anissia 자막을 찾지 못했습니다.');
}
async function downloadHls(url,filePath,event){
  let playlistUrl=url;let text=await providerFetch(playlistUrl,{referer:new URL(url).origin+'/'});
  if(/#EXT-X-STREAM-INF/i.test(text)){const lines=text.split(/\r?\n/);const variants=[];for(let i=0;i<lines.length;i++)if(lines[i].startsWith('#EXT-X-STREAM-INF')){const bandwidth=Number(lines[i].match(/BANDWIDTH=(\d+)/i)?.[1]||0);const child=lines.slice(i+1).find(x=>x.trim()&&!x.startsWith('#'));if(child)variants.push({bandwidth,url:new URL(child.trim(),playlistUrl).href})}const best=variants.sort((a,b)=>b.bandwidth-a.bandwidth)[0];if(!best)throw new Error('HLS 화질 목록을 해석하지 못했습니다.');playlistUrl=best.url;text=await providerFetch(playlistUrl,{referer:url});}
  if(/#EXT-X-KEY:(?![^\n]*METHOD=NONE)/i.test(text))throw new Error('암호화된 HLS는 오프라인 저장을 지원하지 않습니다.');
  const segments=text.split(/\r?\n/).map(x=>x.trim()).filter(x=>x&&!x.startsWith('#')).map(x=>new URL(x,playlistUrl).href);if(!segments.length)throw new Error('HLS 세그먼트를 찾지 못했습니다.');
  // Six segments are on their way at a time (one after another, each waited for, it took as long as the video); they
  // are written in order, each as soon as it and the ones before it are in.
  const segment=async i=>{const response=await fetch(segments[i],{headers:{'User-Agent':LINKKF_UA,Referer:playlistUrl}});if(!response.ok)throw new Error(`세그먼트 ${i+1} HTTP ${response.status}`);return Buffer.from(await response.arrayBuffer())};
  const ahead=[];let asked=0;const fill=()=>{while(asked<segments.length&&ahead.length<6){const next=segment(asked++);next.catch(()=>{});ahead.push(next)}};
  const output=fs.createWriteStream(filePath);try{for(let i=0;i<segments.length;i++){fill();const data=await ahead.shift();if(!output.write(data))await new Promise(resolve=>output.once('drain',resolve));if(!event.sender.isDestroyed())event.sender.send('download:progress',{received:i+1,total:segments.length,percent:Math.round((i+1)/segments.length*100)});}}finally{await new Promise(resolve=>output.end(resolve));}
}

// A saved work's facts for 내 목록 (see library:refresh): its counts as its page gives them, and updatedAt, the day of
// the latest episode that is out (an episode listed ahead of its airing, or one that cannot be played yet, is not).
// Dubs and specials count: a new one is an update too. 링크애니 dates no episode, so its works have no updatedAt.
const LIBRARY_REFRESH_SOURCES=['reanime','miruro','animenosub','ohli24','linkani'];
function libraryFacts(data={},episodes=[],now=Date.now()){
  let latest=0;
  for(const episode of Array.isArray(episodes)?episodes:[]){
    if(episode?.playable===false)continue;
    const time=Date.parse(String(episode?.airedDate||''));
    if(Number.isFinite(time)&&time<=now+12*60*60*1000&&time>latest)latest=time;
  }
  const count=value=>value==null||value===''||!Number.isFinite(Number(value))?null:Math.max(0,Number(value));
  return {availableEpisodes:count(data.availableEpisodes),totalEpisodes:count(data.totalEpisodes),episodes:count(data.episodes),status:String(data.status||''),
    ...(data.subbed==null?{}:{subbed:count(data.subbed)}),...(data.dubbed==null?{}:{dubbed:count(data.dubbed)}),updatedAt:latest?new Date(latest).toISOString():''};
}

function createWindow() {
  const win = new BrowserWindow({
    ...desktopState.bounds(),
    icon: path.join(__dirname, '..', 'build', 'icon.png'),
    backgroundColor: '#121212',
    titleBarStyle: 'hidden',
    // macOS keeps its window buttons at the top left, in the middle of the 64px header (mac.css makes room for them).
    ...(process.platform === 'darwin' ? { trafficLightPosition: { x: 20, y: 25 } } : { titleBarOverlay: { color: '#121212', symbolColor: '#d0cdd6', height: 42 } }),
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      // Timers drive auto skip and autoplay; keep them running in the background.
      backgroundThrottling: false
    }
  });
  mainWindow = win;
  // The window shows the app's own page only. Its page holds the whole window.lilac bridge (downloads, files, mpv), and
  // what it draws comes from other sites: a link or script that got in there must not be able to take the window to
  // another page, which would be handed that bridge. New windows are never opened; an https link goes to the browser.
  const ownPage = pathToFileURL(path.join(__dirname, '..', 'src', 'index.html')).href;
  win.webContents?.setWindowOpenHandler?.(({ url }) => { if (/^https:\/\//i.test(url)) shell.openExternal(url); return { action: 'deny' }; });
  win.webContents?.on?.('will-navigate', (event, url) => { if (String(url).split(/[?#]/)[0] !== ownPage) event.preventDefault(); });
  desktopState.attach(win);
  win.on('closed', () => { if (mainWindow === win) { mainWindow = null; miruroRequest.close(); } });
  win.loadFile(path.join(__dirname, '..', 'src', 'index.html'));
}

app.whenReady().then(async () => {
  if (!singleInstanceLock) return;
  // DNS over HTTPS (falling back to the system's DNS) through Chromium's own resolver: it also asks for the HTTPS records
  // that carry a site's ECH key, so Chromium's requests (the window, the player pages, providerFetch) hide the site's
  // name from ISPs that block by it. Without it a Korean ISP's DNS gives no ECH key and RE:Anime is cut off.
  try{app.configureHostResolver({enableBuiltInResolver:true,secureDnsMode:'automatic',secureDnsServers:['https://cloudflare-dns.com/dns-query','https://dns.google/dns-query']})}catch(error){console.warn('[dns]',error.message)}
  desktopState=new DesktopState({app,screen,Tray,Menu,nativeImage,icon:path.join(__dirname,'..','build',process.platform==='win32'?'icon.ico':'icon.png'),show:()=>{
    if(!startupComplete)return;
    if(!mainWindow||mainWindow.isDestroyed())createWindow();
    if(mainWindow.isMinimized())mainWindow.restore();mainWindow.show();mainWindow.focus();
  }});
  ipcMain.handle('desktop:settings',()=>desktopState.settings());
  ipcMain.handle('desktop:tray',(_,enabled)=>desktopState.setTray(Boolean(enabled)));
  const broadcast=(channel,value)=>BrowserWindow.getAllWindows().forEach(win=>{if(!win.isDestroyed())win.webContents.send(channel,value)});
  const subtitleStore=new SubtitleStore({app,reconvert:reconvertSubtitle});
  // Same order as the player's ensureSubtitle: the preferred source's saved file, the stream's own
  // subtitle, any saved file, then Kairan/Csora.
  const downloadSubtitleKey=job=>{const episode=job.episode||{};return encodeURIComponent(String(episode.url||episode.token||episode.id||episode.number||''))};
  const findDownloadSubtitle=async(job,stream)=>{
    const key=downloadSubtitleKey(job),saved=key?subtitleStore.list(key):[],preferred=job.subtitleSource||'reanime';
    const fromSaved=entry=>({source:entry.source,path:entry.path,assPath:entry.assPath,fonts:entry.fonts||[],label:entry.label});
    // A Korean subtitle comes first: one saved for the episode (the preferred source's, a machine translation standing
    // for the Re:Anime subtitle it was made from when it was the last one put on), the site's Korean track, then
    // Kairan / Csora / Anissia. A saved subtitle in another language (a site's English track, Jimaku) is used only when
    // none of them has one, so a Korean fansub keeps the episode from being translated (track and Jimaku translation).
    const korean=entry=>DOWNLOAD_KOREAN_SOURCES.includes(entry?.source);
    const savedPreferred=(preferred==='reanime'&&saved[0]?.source==='gemini'&&saved[0])||saved.find(entry=>entry.source===preferred);if(korean(savedPreferred))return fromSaved(savedPreferred);
    if(stream?.subtitleUrl)return {stream:true};
    const savedKorean=saved.find(korean);if(savedKorean)return fromSaved(savedKorean);
    // Another site's Korean track of the episode (RE:Anime, Miruro) before the blogs, as in the player. It is timed for
    // that site's video: the player syncs it to the saved one when it is played (자막 싱크 자동 맞추기).
    if(job.otherSiteTracks!==false){
      const track=await otherSiteKoreanTrack(job.anime||{},job.episode||{});
      if(track)try{const file=track.path&&fs.existsSync(track.path)?{path:track.path,assPath:track.assPath||null}:subtitleResult(await saveRemoteSubtitle(track.url,remoteTrackOptions(track.url,track.referer)));return {source:'reanime',korean:true,path:file.path,assPath:file.assPath,fonts:[],label:`${{miruro:'Miruro',ohli24:'애니24',linkani:'링크애니',linkkf:'Linkkf'}[track.origin]||'Re:Anime'} ${track.label} 자막`}}catch{/* the blogs then */}
    }
    const search=communitySearch(job);
    for(const source of COMMUNITY_SOURCES.includes(preferred)?[preferred,...COMMUNITY_SOURCES.filter(x=>x!==preferred)]:COMMUNITY_SOURCES){
      try{return await search(source)}catch{/* next source */}
    }
    const other=savedPreferred||saved[0];return other?fromSaved(other):null;
  };
  // One online source's Korean subtitle for a download (the Korean titles are looked up once per download).
  const communitySearch=job=>{
    const anime=job.anime||{},title=job.title||anime.title||'',episode=Number(job.episodeNumber)||1;
    const titles=['reanime','animenosub','miruro'].includes(anime.provider)?koreanTitleCandidates(title,anime).catch(()=>[title]):Promise.resolve([title]),offsets=previousSeasonEpisodes(anime,title).catch(()=>[]);
    return async source=>{const result=await findCommunitySubtitleByTitles(source,await titles,episode,{originalTitle:anime.title||'',offsets:await offsets});return {source,path:result.path,assPath:result.assPath,fonts:result.fonts,label:communitySubtitleLabel(source,result)}};
  };
  // The episode's best Jimaku file (saved for the episode too, so the player offers it), translated when 설정 > Jimaku
  // 자막 자동 번역 is the API or the local AI and one of them is set up.
  const jimakuTranslation=()=>{const setting=translator().settings().jimakuTranslate;return setting!=='off'&&translator().ready()?setting:null};
  const findDownloadJimaku=async job=>{
    const anime=job.anime||{},episode=Number(job.episodeNumber)||1,[file]=await jimakuEpisodeFiles(anime,episode).catch(()=>[]);if(!file)return null;
    const result=await jimakuDownload(file,anime,episode),key=downloadSubtitleKey(job);
    if(key)subtitleStore.save(key,{source:'jimaku',label:'Jimaku 자막',path:result.path,assPath:result.assPath,fonts:result.fonts});
    return {path:result.path,assPath:result.assPath,fonts:result.fonts,label:'Jimaku 일본어 자막'};
  };
  // Automatic downloads translate Jimaku only when no Korean subtitle was found.
  const translateDownloadJimaku=async(job,file,primary=true)=>{
    const provider=jimakuTranslation();if(!provider)return null;
    const title=job.displayTitles?.ko||job.title||'',result=await translator().translate({file,title,provider,context:await translationContext(job.anime||{},title)});
    const label=`${result.engine||'AI'} 번역 (Jimaku)`,key=downloadSubtitleKey(job);
    if(key&&!result.failed)subtitleStore.save(key,{source:'gemini',label,path:result.path,behind:!primary,from:file,fromName:'Jimaku'});
    return {path:result.path,label};
  };
  // Android LilacDownloadService: AniSkip timestamps are saved with the download (one retry after 500 ms);
  // without them the local analyzer runs over the anime's other downloaded episodes.
  const findDownloadSkips=async job=>{
    // A special (OVA, SP) is not one of the series' numbered episodes, whose times these are.
    if(job.episode?.special)return [];
    let anilistId=job.episode?.anilistId||job.anime?.anilistId||null,malId=job.episode?.malId||job.anime?.malId||null;
    if(!anilistId&&!malId&&['ohli24','linkani'].includes(job.anime?.provider)&&!hasHangul(job.anime.title_japanese))({anilistId=null,malId=null}=await ohliAnilist(String(job.anime.title_japanese||''),job.anime.year)||{});
    const lookup=()=>androidOnlineSkipTimes({episode:job.episodeNumber,anilistId,malId,duration:job.duration||0}).catch(()=>[]);
    let segments=await lookup();if(!segments.length){await new Promise(resolve=>setTimeout(resolve,500));segments=await lookup()}
    return segments;
  };
  const analyzeDownload=async(job,siblings)=>analyzeOfflineOpEd({title:job.title,episode:job.episodeNumber,currentUrl:pathToFileURL(job.filePath).href,duration:job.duration,candidates:siblings.map(item=>({...item.episode,number:item.episodeNumber,localUrl:pathToFileURL(item.filePath).href}))});
  downloadManager=new DownloadManager({app,resolveTitles:anime=>resolveDisplayTitle(anime),otherSiteTracks:job=>allOtherSiteTracksFor(job.anime||{},job.episode||{}),
    saveTrack:(url,referer)=>saveRemoteSubtitle(String(url),remoteTrackOptions(url,referer)).then(file=>subtitleResult(file)),
    translateTrack:async(file,title,anime)=>{const settings=translator().settings();return translator().ready()&&settings.translateDownloads?translator().translate({file,title,context:await translationContext(anime||{},title)}):null},findSubtitle:findDownloadSubtitle,findJimaku:findDownloadJimaku,translateJimaku:translateDownloadJimaku,jimakuTranslates:()=>Boolean(jimakuTranslation()),findSkips:findDownloadSkips,analyzeOpEd:analyzeDownload,// Animenosub and Miruro downloads follow the player: the RAW video when the episode has a Korean subtitle (saved or found
    // by the same search the download attaches afterwards) or a Jimaku file it will translate, else SUB with its
    // burned-in English.
    resolveEpisode:async(episode,job)=>{if(!['animenosub','miruro'].includes(episode?.provider))return resolveProviderEpisode(episode);const korean=await findDownloadSubtitle(job,null).catch(()=>null),jimaku=!korean&&jimakuTranslation()&&(await jimakuEpisodeFiles(job.anime||{},Number(job.episodeNumber)||1).catch(()=>[])).length;return resolveProviderEpisode({...episode,prefer:korean||jimaku?'raw':'sub',download:true})},resolveLinkkf:async episode=>{
    let playerUrl='';try{const root=await linkkfFetch(`https://emdlinkkf.5imgdarr.top/apilink2.php?data=${encodeURIComponent(episode.token)}`);const links=Array.isArray(root.data)?root.data:[];playerUrl=(links.find(x=>String(x.server).toUpperCase()==='NR-HD')||links[0]||{}).link||'';}catch{}
    if(!playerUrl)playerUrl=`${LINKKF_WEB}/up/${encodeURIComponent(episode.postId)}/watch/?slug=${encodeURIComponent(episode.slug)}`;return resolveStreamPage(playerUrl,`${LINKKF_WEB}/`,15000);
  },broadcast});
  // A Miruro stream's playlists and segments (main window video requests) carry its Referer/Origin, and those hosts
  // only allow their own site's origin, so the answer is opened to the player.
  const playerMediaRequest=details=>Boolean(playerStreamHeaders)&&['xhr','media'].includes(details.resourceType)&&/^https?:/i.test(details.url)&&!details.url.startsWith(MIRURO_WEB)&&details.webContentsId!==undefined&&details.webContentsId===mainWindow?.webContents?.id;
  session.defaultSession.webRequest.onBeforeSendHeaders({urls:['*://*/*']},(details,callback)=>{let headers=details.requestHeaders||{};const host=new URL(details.url).host,remembered=resolvedStreamHeaders.get(host)||(playerMediaRequest(details)?playerStreamHeaders:null);if(remembered){for(const [key,value] of Object.entries(remembered)){if(['referer','origin','user-agent','cookie','authorization'].includes(key.toLowerCase())&&value)headers[key]=value;}}callback({requestHeaders:headers});});
  session.defaultSession.webRequest.onHeadersReceived({urls:['*://*/*']},(details,callback)=>{
    const directVideo=details.resourceType==='media'&&details.webContentsId===mainWindow?.webContents?.id&&/^https?:/i.test(details.url)&&!details.url.startsWith(MIRURO_WEB);
    if(!playerMediaRequest(details)&&!directVideo)return callback({});
    const headers={...details.responseHeaders};for(const key of Object.keys(headers))if(/^access-control-allow-(?:origin|credentials)$/i.test(key))delete headers[key];
    headers['Access-Control-Allow-Origin']=['*'];callback({responseHeaders:headers});
  });
  ipcMain.handle('anime:season', () => api('/seasons/now?limit=20&sfw=true'));
  const weeklySchedule = createWeeklySchedule(day => anissiaFetch(`/anime/schedule/${day}`));
  ipcMain.handle('anime:weekly-schedule', (_, day) => weeklySchedule(day));
  const providerSchedule = createProviderSchedule({
    fallback: weeklySchedule,
    reanimeBase: REANIME_WEB, reanimeFetch: url => providerFetch(url, { json: true, referer: `${REANIME_WEB}/schedule` }), reanimeItems,
    miruroApi, miruroItem,
    animenosubBase: ANIMENOSUB_WEB, animenosubFetch: providerFetch, animenosubItems: animenosubList,
    ohliBase: OHLI24_WEB, ohliPage, ohliAnime,
    linkaniBase: LINKANI_WEB, linkaniFetch, linkaniItems,
    linkkfBase: LINKKF_API, linkkfTags: LINKKF_SCHEDULE_TAGS, linkkfFetch, linkkfAnime
  });
  ipcMain.handle('provider:schedule', (_, provider, day) => providerSchedule(provider, day));
  ipcMain.handle('anime:top', () => api('/top/anime?filter=bypopularity&limit=20&sfw=true'));
  ipcMain.handle('anime:search', (_, query) => api(`/anime?q=${encodeURIComponent(query)}&limit=24&sfw=true&order_by=popularity`));
  ipcMain.handle('anime:detail', (_, id) => api(`/anime/${Number(id)}/full`));
  ipcMain.handle('linkkf:home', async (_, page = 1, limit = 20) => {
    const root = await linkkfFetch(`${LINKKF_API}/filter.php?page=${Number(page)}&limit=${Number(limit)}`);
    return { data: (root.data || []).map(linkkfAnime) };
  });
  ipcMain.handle('linkkf:detail', async (_, postId) => {
    const root = await linkkfFetch(`${LINKKF_API}/single.php?postid=${encodeURIComponent(postId)}`);
    return { data: linkkfAnime(root.data || {}) };
  });
  ipcMain.handle('linkkf:schedule', async () => {
    const days = await Promise.all(LINKKF_SCHEDULE_TAGS.map(tag => linkkfFetch(`${LINKKF_API}/singlefilter.php?categorytagid=${tag}&limit=50`).then(root => (root.data || []).map(linkkfAnime)).catch(() => [])));
    return days;
  });
  ipcMain.handle('linkkf:sections', async () => {
    const entries = await Promise.all(Object.entries(LINKKF_SEASON_TYPES).map(([key, tag]) => linkkfFilter({ page: 1, limit: 10, seasonTypeIds: [tag] }).then(result => [key, result.data]).catch(() => [key, []])));
    return Object.fromEntries(entries);
  });
  ipcMain.handle('linkkf:filter-tags', () => linkkfFilterTags());
  ipcMain.handle('linkkf:filter', (_, request) => linkkfFilter(request));
  ipcMain.handle('linkkf:search', async (_, query = '') => {
    const key = linkkfSearchKey(query); if (!key) return { data: [] };
    const catalog = await linkkfCatalog();
    const data = catalog.filter(a => [a.title, a.title_english, a.title_japanese, a.romaji, a.synonyms, ...(a.genres || []).map(g => g.name)].some(value => linkkfSearchKey(value).includes(key)));
    return { data, total: data.length };
  });
  // Android records a Linkkf view after the detail page has been open for 9 s, then refreshes the counters.
  ipcMain.handle('linkkf:record-view', async (_, postId = '') => {
    const id = String(postId || '').trim(); if (!/^\d+$/.test(id)) return null;
    const form = new FormData(); form.append('action', 'record'); form.append('id', id);
    try { await fetch(`${LINKKF_API}/view.php`, { method: 'POST', body: form, headers: { 'User-Agent': LINKKF_UA, Referer: `${LINKKF_WEB}/up/${id}/` } }); } catch { /* counters are best effort */ }
    return linkkfFetch(`${LINKKF_API}/view.php?action=get&id=${encodeURIComponent(id)}`).then(root => root.status === 'success' && root.data ? { day: Number(root.data.day_views) || 0, week: Number(root.data.week_views) || 0, month: Number(root.data.month_views) || 0, total: Number(root.data.total_views) || 0 } : null).catch(() => null);
  });
  ipcMain.handle('linkkf:extras', async (_, anime = {}) => {
    const postId = String(anime.id || '');
    const stats = await linkkfFetch(`${LINKKF_API}/view.php?action=get&id=${encodeURIComponent(postId)}`).then(root => root.status === 'success' && root.data ? { day: Number(root.data.day_views) || 0, week: Number(root.data.week_views) || 0, month: Number(root.data.month_views) || 0, total: Number(root.data.total_views) || 0 } : null).catch(() => null);
    const related = (await Promise.all((anime.seriesTagIds || []).map(async tagId => {
      try {
        const tax = await linkkfFetch(`${LINKKF_API}/link/tax.php?taxonomy=anime-aniss&tag_ID=${Number(tagId)}`), term = (tax.terms || [])[0] || {};
        const root = await linkkfFetch(`${LINKKF_API}/singlefilter.php?postanisstagid=${Number(tagId)}&limit=25`);
        const items = (root.data || []).map(linkkfAnime).filter(item => item.id && item.id !== postId);
        return items.length ? { id: Number(tagId), name: String(term.name || '').trim() || `Series ${tagId}`, count: Number(term.count) || 0, items } : null;
      } catch { return null; }
    }))).filter(Boolean).sort((a, b) => b.count - a.count);
    return { stats, related };
  });
  ipcMain.handle('linkkf:episodes', (_, postId) => linkkfServers(postId));
  ipcMain.handle('linkkf:resolve', async (_, episode) => { playerStreamHeaders=null; return resolveLinkkfStream(episode); });
  // Home rails, most popular first and only shows that already have episodes (early in a season most are still to
  // air): "2026 가을 신작" (this season; Re:Anime and Miruro filter their catalog by season and year, Animenosub its
  // list by season tag) and "방영 중" (airing now). Seasons follow the anime calendar (January winter, April spring,
  // July summer, October autumn).
  async function homeShows(provider,kind){
    const now=new Date(),year=now.getFullYear(),index=Math.floor(now.getMonth()/3),season=['WINTER','SPRING','SUMMER','FALL'][index];
    const current=kind==='season',data=[];
    if (provider === 'reanime') {
      const filter=current?`season=${season}&year=${year}`:'status=RELEASING&sort=popularity';
      const root=await providerFetch(`${REANIME_WEB}/api/v1/search?limit=100&offset=0&${filter}`,{json:true,referer:`${REANIME_WEB}/search`});
      // Its status can say "Not Yet Released" for a show with episodes, so the episode counts decide.
      data.push(...reanimeItems(root).filter(item=>item.subbed>0||item.dubbed>0));
    } else if (provider === 'miruro') {
      let cursor;const candidates=[];
      for(let page=0;page<6&&candidates.length<40;page++){
        const root=await miruroApi('anime',current?{season,season_year:year,sort:'-popularity',limit:15,cursor}:{status:'RELEASING',sort:'-popularity',limit:15,cursor});
        candidates.push(...(root.data||[]).filter(raw=>raw.status!=='NOT_YET_RELEASED'&&Object.values(raw.episode_counts||{}).some(count=>Number(count)>0)));
        cursor=root.next_cursor;if(!root.has_more||!cursor)break;
      }
      // Its status and counts can promise episodes of a new show that has none to play yet (Cyberpunk: Edgerunners 2 had
      // 9, Narumi's Week at Work 4), so this season's shows are checked against their episode lists.
      if(current){
        let next=0;const playable=new Set();
        await Promise.all(Array.from({length:6},async()=>{while(next<candidates.length){const raw=candidates[next++];if(await miruroHasEpisodes(raw))playable.add(raw.id)}}));
        data.push(...candidates.filter(raw=>playable.has(raw.id)).map(miruroItem));
      }else data.push(...candidates.map(miruroItem));
    } else if (provider === 'animenosub') {
      const filter=current?`season%5B0%5D=${season.toLowerCase()}-${year}`:'status=ongoing';
      // The three pages are asked for together (one after another took 2.5-3.5 s); a page past the last one is empty.
      const pages=await Promise.all([1,2,3].map(page=>providerFetch(`${ANIMENOSUB_WEB}/anime/?${page>1?`page=${page}&`:''}${filter}&order=popular`,{referer:`${ANIMENOSUB_WEB}/`}).catch(error=>{if(page===1)throw error;return ''})));
      for(const html of pages){
        // Only the result cards (the page also links its own views such as "Text Mode" under /anime/), without the
        // ones ribboned "Upcoming".
        const $=cheerio.load(html),cards=$('article.bs');if(!cards.length)break;
        const items=animenosubList(cards.filter((_,node)=>!/upcoming/i.test($(node).find('.ans-status-ribbon').text())).map((_,node)=>$.html(node)).get().join(''));
        data.push(...items.filter(item=>!data.some(known=>known.mal_id===item.mal_id)));
      }
    } else if (provider === 'ohli24') {
      // 이번 시즌 신작: the airing list (updated first); it has no separate "airing" rail.
      if(current)data.push(...await ohliAiring());
    } else if (provider === 'linkani') {
      // 이번 시즌 신작: this year's shows, newest update first (two pages); 방영 중: today's weekday.
      if(current){const pages=await Promise.all([1,2].map(page=>linkaniFetch(`${LINKANI_WEB}/list/2/year/${year}/${page>1?`page/${page}/`:''}`)));for(const html of pages)data.push(...linkaniItems(html).filter(item=>!data.some(known=>known.mal_id===item.mal_id)));return {data,label:`${year}년`}}
      data.push(...linkaniItems(await linkaniFetch(`${LINKANI_WEB}/list/2/class/${encodeURIComponent('일월화수목금토'[new Date().getDay()])}/`)));
    } else throw new Error('지원하지 않는 콘텐츠 소스입니다.');
    return {data,label:current?`${year} ${['겨울','봄','여름','가을'][index]}`:''};
  }
  // Kept for ten minutes and shared while asked: switching sources back and forth, or the home and the schedule asking
  // at once, do not load a source's lists again. A failure is not kept.
  const homeShowsCache=new Map();
  const cachedHomeShows=(provider,kind)=>{
    const key=`${provider}|${kind}`,kept=homeShowsCache.get(key);if(kept&&Date.now()-kept.at<10*60000)return kept.promise;
    const promise=homeShows(provider,kind);homeShowsCache.set(key,{at:Date.now(),promise});
    promise.catch(()=>{if(homeShowsCache.get(key)?.promise===promise)homeShowsCache.delete(key)});
    return promise;
  };
  ipcMain.handle('provider:season', (_, provider) => cachedHomeShows(provider,'season'));
  ipcMain.handle('provider:airing', (_, provider) => cachedHomeShows(provider,'airing'));
  catalogUpdates = createCatalogUpdates({
    reanimeBase: REANIME_WEB, reanimeFetch: url => providerFetch(url, { json: true, referer: `${REANIME_WEB}/` }), reanimeItems, miruroApi, miruroItem,
    animenosubBase: ANIMENOSUB_WEB, animenosubFetch: url => providerFetch(url, { referer: `${ANIMENOSUB_WEB}/` }), animenosubItems: animenosubList,
    linkaniBase: LINKANI_WEB, linkaniFetch, linkaniItems, ohliAiring, ohliBrowse
  });
  ipcMain.handle('catalog:updates', (_, provider, offset) => catalogUpdates.page(String(provider || ''), offset));
  const catalogBrowser = createCatalogBrowser({
    reanimeBase: REANIME_WEB, reanimeFetch: url => providerFetch(url, { json: true, referer: `${REANIME_WEB}/search` }), reanimeItems, reanimeReleaseItems: () => sortedFromIndex('reanime', 'year'),
    animenosubBase: ANIMENOSUB_WEB, animenosubFetch: url => providerFetch(url, { referer: `${ANIMENOSUB_WEB}/` }), animenosubItems: animenosubList,
    linkkfTags: linkkfFilterTags, linkkfFilter, miruroApi, miruroItem, updates: catalogUpdates,
    linkaniBase: LINKANI_WEB, linkaniFetch, linkaniItems, ohliAiring, ohliBrowse, ohliBase: OHLI24_WEB, ohliPage, ohliAnime
  });
  ipcMain.handle('catalog:facets', (_, provider) => catalogBrowser.facets(String(provider || '')));
  ipcMain.handle('catalog:browse', (_, provider, request) => catalogBrowser.browse(String(provider || ''), request || {}));
  ipcMain.handle('provider:catalog', async (_, provider, query = '', offset = 0, sort = '') => {
    if (sort && !query) return sortedCatalog(provider, String(sort), offset);
    if (provider === 'reanime') {
      const pageOffset=Math.max(0,Number(offset)||0),url=new URL('/api/v1/search',REANIME_WEB);if(query)url.searchParams.set('q',query);url.searchParams.set('limit','36');url.searchParams.set('offset',String(pageOffset));const root=await providerFetch(url.href,{json:true,referer:`${REANIME_WEB}/search?limit=36&offset=${pageOffset}`});return {data:reanimeItems(root),total:Number(root?.total)||null,offset:pageOffset,limit:36};
    }
    if (provider === 'animenosub') {
      const page=Math.max(1,Number(offset)||1),base=query?`${ANIMENOSUB_WEB}/?s=${encodeURIComponent(query)}`:(page===1?`${ANIMENOSUB_WEB}/`:`${ANIMENOSUB_WEB}/page/${page}/`),url=query&&page>1?`${ANIMENOSUB_WEB}/page/${page}/?s=${encodeURIComponent(query)}`:base;const data=animenosubList(await providerFetch(url,{referer:`${ANIMENOSUB_WEB}/`}),undefined,{onlyResults:Boolean(query)});return {data,offset:page,nextOffset:page+1,done:data.length===0};
    }
    if (provider === 'ohli24') {
      // A search is one page; the list is the airing shows, then the finished ones page by page.
      if(query)return {data:await ohliSearch(query),offset:1,nextOffset:null,done:true};
      const page=Math.max(1,Number(offset)||1),result=await ohliBrowse(page);
      return {data:result.data,offset:page,nextOffset:page+1,done:result.done};
    }
    if (provider === 'linkani') {
      const page=Math.max(1,Number(offset)||1),searchUrl=(text,at=1)=>`${LINKANI_WEB}/view/${at>1?`page/${at}/`:''}?wd=${encodeURIComponent(text)}`,url=query?searchUrl(query,page):`${LINKANI_WEB}/list/2/${page>1?`page/${page}/`:''}`;
      const data=linkaniItems(await linkaniFetch(url));
      // A search that found nothing as spaced is tried again by pieces (one page of them).
      if(query&&page===1&&!data.length){const spaced=await searchIgnoringSpaces(query,async text=>linkaniItems(await linkaniFetch(searchUrl(text))),item=>[item.title]);return {data:spaced,offset:1,nextOffset:null,done:true}}
      return {data,offset:page,nextOffset:page+1,done:!data.length||(Boolean(query)&&data.length<30)};
    }
    if (provider === 'miruro') {
      // offset is the cursor of the next page (none for the first).
      const root=await miruroApi('anime',query?{q:query,limit:15,sort:'-popularity',cursor:offset||undefined}:{sort:'-popularity',limit:15,cursor:offset||undefined});
      return {data:(root.data||[]).map(miruroItem),offset,nextOffset:root.next_cursor||null,done:!root.has_more||!root.next_cursor};
    }
    throw new Error('지원하지 않는 콘텐츠 소스입니다.');
  });
  const loadProviderDetail = async anime => {
    if (anime.provider === 'miruro') return miruroDetail(anime);
    if (anime.provider === 'ohli24') return ohliDetail(anime);
    if (anime.provider === 'linkani') return linkaniDetail(anime);
    if (anime.provider === 'reanime') {
      // The series route and the episode route go out together; the series page only when one of them fails.
      let html=null;const page=()=>html??=providerFetch(anime.url,{referer:`${REANIME_WEB}/`});
      const listed=providerFetch(`${REANIME_WEB}/api/v1/anime/${encodeURIComponent(anime.id)}/episodes?limit=2000`,{json:true,referer:anime.url});listed.catch(()=>{});
      const detail=await reanimeDetail(anime,page);
      return {data:detail,episodes:await reanimeEpisodes(detail,page,listed),unavailable:false};
    }
    const html=await providerFetch(anime.url,{referer:new URL(anime.url).origin+'/'});
    const detail=anime.provider==='animenosub'?animenosubDetail(html,anime):{...anime,synopsis:cheerio.load(html)('meta[name=description]').attr('content')||anime.synopsis};
    const episodes=providerEpisodes(html,anime.provider,detail);
    if(anime.provider==='animenosub')detail.availableEpisodes=Math.max(0,...episodes.map(episode=>Number(episode.number)||0));
    return {data:detail,episodes,unavailable:false};
  };
  // A series' page is asked for again within moments (the home banner reads it, then opening the series does): the
  // answer is kept for 5 minutes, and a second ask while the first is on its way waits for it. A failed one is not kept.
  // Kept for the session per work; a lookup that fails is tried again next time.
  const episodeThumbs=new Map();
  ipcMain.handle('episode:thumbnails',(_,anime={})=>{
    const key=`${anime?.provider}|${anime?.id??anime?.mal_id}`;
    if(!episodeThumbs.has(key)){const promise=episodeThumbnails(anime||{});episodeThumbs.set(key,promise);promise.catch(()=>episodeThumbs.delete(key))}
    return episodeThumbs.get(key).catch(()=>({}));
  });
  const providerDetails=new Map();
  const providerDetail = anime => {
    const key=`${anime?.provider}|${anime?.url||anime?.id||anime?.mal_id}`,kept=providerDetails.get(key);
    if(kept&&Date.now()-kept.at<5*60000)return kept.promise;
    const promise=loadProviderDetail(anime);providerDetails.set(key,{at:Date.now(),promise});
    promise.catch(()=>{if(providerDetails.get(key)?.promise===promise)providerDetails.delete(key)});
    if(providerDetails.size>200)providerDetails.delete(providerDetails.keys().next().value);
    return promise;
  };
  ipcMain.handle('provider:detail', (_, anime) => providerDetail(anime));
  // 내 목록 (GitHub issue #28): what a saved work has now, read from its own page: its episode counts (a card kept the
  // counts of the day it was saved) and the day of its latest episode (최근 업데이트순 had dates for RE:Anime and
  // Miruro only, and only for works in their recent lists). Three works at a time, 40 a call; the page decides which
  // works are due (see src/catalog-updates.js). A work that cannot be read is left out, and tried again later.
  ipcMain.handle('library:refresh', async (_, list = []) => {
    const items=(Array.isArray(list)?list:[]).filter(anime=>LIBRARY_REFRESH_SOURCES.includes(anime?.provider)&&anime.mal_id!=null&&(anime.url||anime.id)).slice(0,40),results=[];let next=0;
    await Promise.all(Array.from({length:3},async()=>{while(next<items.length){const anime=items[next++];try{const {data,episodes}=await providerDetail(anime);results.push({mal_id:anime.mal_id,...libraryFacts(data,episodes)})}catch{/* later */}}}));
    return results;
  });
  // The player's own resolves (downloads resolve in the background through resolveProviderEpisode directly).
  ipcMain.handle('provider:resolve', async (_, episode) => {
    playerStreamHeaders = null;
    const stream = await resolveProviderEpisode(episode);
    if (['miruro', 'ohli24'].includes(episode?.provider)) playerStreamHeaders = stream.headers || null;
    return stream;
  });
  // 다음 화 미리 준비: the next episode's stream found while this one plays. playerStreamHeaders (the headers the player's
  // requests get) belong to the episode playing, so they are set only when the prepared stream is played (stream:use).
  ipcMain.handle('provider:prepare', (_, episode) => episode?.resolveKind === 'linkkf' ? resolveLinkkfStream(episode) : resolveProviderEpisode(episode));
  ipcMain.handle('stream:use', (_, episode, stream) => { playerStreamHeaders = ['miruro', 'ohli24'].includes(episode?.provider) ? stream?.headers || null : null; return true; });
  // The first segments of a stream made ready ahead, fetched now and held by the local proxy until it plays (FlixCloud
  // streams: the slow part of opening one, about 6 s, is its first segments). The playlists (video, and audio when it
  // is apart) are read through the proxy, which also notes where each segment sits for its fetching ahead later.
  // The proxy holds the playlists read here (x-lilac-hold) for the player too. `at` is where the episode will start (its
  // saved progress, 0-1): the player loads the first segment, then the one there; the proxy's fetching ahead takes over
  // after the two that follow it. The init segment (EXT-X-MAP) is held when the playlist has one.
  ipcMain.handle('stream:warm', async (_, url, at = 0) => {
    if (!/^http:\/\/127\.0\.0\.1:\d+\/__flix\//i.test(url || '')) return 0;
    const read = async address => { const response = await fetch(address, { headers: { 'x-lilac-hold': '1' }, signal: AbortSignal.timeout(15000) }); return response.ok ? response.text() : ''; };
    const entries = (text, base) => { const out = [], maps = []; let duration = 0; for (const line of String(text).split(/\r?\n/)) { const t = line.trim(); if (!t) continue; if (t.startsWith('#')) { const inf = t.match(/^#EXTINF:([\d.]+)/i), uri = t.match(/URI="([^"]+)"/i); if (inf) duration = Number(inf[1]) || 0; if (uri && /^#EXT-X-MEDIA/i.test(t)) out.push({ url: new URL(uri[1], base).href, duration: 0 }); if (uri && /^#EXT-X-MAP/i.test(t)) maps.push(new URL(uri[1], base).href); continue; } out.push({ url: new URL(t, base).href, duration }); duration = 0; } return { out, maps }; };
    try {
      const master = await read(url), lists = /#EXT-X-STREAM-INF|#EXT-X-MEDIA/i.test(master) ? entries(master, url).out.map(item => item.url) : [url];
      const segments = [], start = Math.min(Math.max(Number(at) || 0, 0), 1);
      for (const list of lists.slice(0, 2)) {
        const { out: items, maps } = entries(list === url ? master : await read(list), list), total = items.reduce((sum, item) => sum + item.duration, 0);
        let index = 0;
        for (let time = 0; index < items.length - 1 && time + items[index].duration <= total * start; index++) time += items[index].duration;
        segments.push(...maps, items[0]?.url, ...items.slice(index, index + 3).map(item => item.url));
      }
      return primeFlix(segments.filter(Boolean));
    } catch { return 0; }
  });
  // Whether a stream found earlier still answers (its address may carry a token that runs out): its first bytes.
  ipcMain.handle('stream:alive', async (_, url, headers = {}) => {
    if (!/^https?:/i.test(url || '')) return false;
    // A playlist the local proxy holds stays held for the player (x-lilac-hold); the proxy checks its token.
    try { const response = await fetch(url, { headers: { ...(headers || {}), ...(/^http:\/\/127\.0\.0\.1:\d+\/__flix\//i.test(url) ? { 'x-lilac-hold': '1' } : {}), Range: 'bytes=0-1023' }, signal: AbortSignal.timeout(8000) }); response.body?.cancel?.(); return response.ok || response.status === 206; } catch { return false; }
  });
  ipcMain.handle('provider:subtitle-tracks', (_, episode) => reanimeSubtitleTracks(episode));
  // The same episode's tracks on the other sites (RE:Anime, Miruro; never the one playing), each marked crossSite.
  ipcMain.handle('provider:cross-site-tracks', (_, episode, anime = null) => crossSiteTracks.tracks({ ...(anime || {}), provider: anime?.provider || episode?.provider || '' }, episode || {}));
  // The Korean sites' files of the same episode (slower; the player adds them when they come).
  ipcMain.handle('provider:korean-site-tracks', (_, episode, anime = null) => koreanSiteTracksFor(anime || {}, episode || {}));
  ipcMain.handle('cover:data', (_, url) => coverDataUrl(url));
  updater=new Updater({app,broadcast});
  // Device sync talks to the user's own server: never through the WireGuard tunnel.
  const deviceSync=new DeviceSync({app,fetchImpl:directFetch});
  ipcMain.handle('device-sync:status',()=>deviceSync.status());
  ipcMain.handle('device-sync:connect',(_,server,password)=>deviceSync.connect(server,password));
  ipcMain.handle('device-sync:disconnect',()=>deviceSync.disconnect());
  ipcMain.handle('device-sync:request',(_,method,pathname,body)=>deviceSync.request(String(method||''),String(pathname||''),body));
  ipcMain.handle('subtitle-store:list',(_,key)=>subtitleStore.list(String(key||'')));
  ipcMain.handle('subtitle-store:save',(_,key,entry)=>subtitleStore.save(String(key||''),entry));
  ipcMain.handle('subtitle-store:remove',(_,key,id)=>subtitleStore.remove(String(key||''),String(id||'')));
  // 자막 싱크 맞추기: sync() runs ffsubsync over the whole episode and gives a retimed copy of the subtitle (its ASS too),
  // for every subtitle put on (in the background) and for the button. ffsubsync is installed without asking (as the
  // OP/ED analysis works), its progress shown on the player.
  // Remote HLS is read through the local proxy (disguised segments), as Whisper reads it.
  const ffmpegStream=(url,headers)=>createFlixProxyUrl(url,'',{...headers,'User-Agent':headers?.['User-Agent']||LINKKF_UA});
  subtitleSync=createSubtitleSync({userData:app.getPath('userData'),ffmpegPath:require('ffmpeg-static').replace('app.asar','app.asar.unpacked'),managedRoot:subtitleStore.managedRoot,proxy:ffmpegStream});
  ipcMain.handle('subtitle-sync:run',async(event,request={})=>{
    const status=(message,progress=null)=>{if(!event.sender.isDestroyed())event.sender.send('subtitle-sync:status',{message,progress})};
    try{return await subtitleSync.sync({...request,status})}catch(error){if(error.canceled)return {canceled:true};throw error}
  });
  // Installed in the background a little after start (the player asks while 자동으로 맞추기 is on), so the first sync
  // does not wait for it; a failed try is made again at the next start, or by the first sync.
  ipcMain.handle('subtitle-sync:prepare',()=>{if(!subtitleSync.installed())subtitleSync.install().catch(()=>{});return true});
  ipcMain.handle('subtitle-sync:retime',(_,request={})=>subtitleSync.retime({subtitlePath:String(request.subtitlePath||''),assPath:request.assPath?String(request.assPath):null,offset:Number(request.offset),scale:Number(request.scale)||1,segments:Array.isArray(request.segments)?request.segments.map(segment=>({from:Number(segment?.from),shift:Number(segment?.shift)})):null}));
  ipcMain.handle('subtitle-sync:cancel',()=>{subtitleSync.cancel();return true});
  // Whisper AI 자막: the episode's Japanese speech made into a subtitle (see whisper.cjs). Lines and progress go to the
  // window that asked, as they come.
  whisper=createWhisper({userData:app.getPath('userData'),ffmpegPath:require('ffmpeg-static').replace('app.asar','app.asar.unpacked'),subtitleRoot:subtitleStore.managedRoot,proxy:ffmpegStream});
  const whisperEvent=(event,value)=>{if(!event.sender.isDestroyed())event.sender.send('whisper:progress',value)};
  ipcMain.handle('whisper:status',()=>whisper.status());
  ipcMain.handle('whisper:select',(_,id)=>whisper.select(String(id||'')));
  ipcMain.handle('whisper:install',event=>whisper.install((message,progress)=>whisperEvent(event,{kind:'install',message,progress})));
  ipcMain.handle('whisper:download',(event,id)=>whisper.downloadModel(String(id||''),progress=>whisperEvent(event,{kind:'model',id,progress})));
  ipcMain.handle('whisper:remove',(_,id)=>whisper.removeModel(String(id||'')));
  ipcMain.handle('whisper:transcribe',async(event,request={})=>{
    const id=Number(request.id)||0;
    try{return await whisper.transcribe({key:String(request.key||''),videoUrl:String(request.videoUrl||''),headers:request.headers||{},startAt:Number(request.startAt)||0,duration:Number(request.duration)||0,background:request.background===true},value=>whisperEvent(event,{kind:'run',id,...value}))}
    catch(error){if(error.canceled)return {canceled:true};throw error}
  });
  ipcMain.handle('whisper:cancel',()=>whisper.cancel());
  ipcMain.handle('whisper:jump',(_,seconds)=>whisper.jump(Number(seconds)||0));
  // 설정 > 자막 캐시: the subtitle files no saved subtitle uses (translations, downloads, partial results), removed by
  // hand, and by themselves a minute after start once a month old.
  ipcMain.handle('subtitle-cache:usage',()=>subtitleStore.usage());
  ipcMain.handle('subtitle-cache:clean',()=>({...subtitleStore.clean(),...subtitleStore.usage()}));
  ipcMain.handle('subtitle-cache:clear-all',()=>({...subtitleStore.clearAll(),...subtitleStore.usage()}));
  setTimeout(()=>{try{subtitleStore.clean({olderThan:30*24*60*60*1000})}catch{}},60000).unref?.();
  // The window buttons Windows draws over the page: in the theme's colors, and over the player in a window white on the
  // video, or not drawn at all while the player's controls are hidden (they come back with the controls).
  const windowButtons=new WeakMap();
  const paintWindowButtons=win=>{const {light=false,mode='page'}=windowButtons.get(win)||{};if(process.platform==='darwin'){win.setWindowButtonVisibility(mode!=='hidden');return}win.setTitleBarOverlay({...(mode==='hidden'?{color:'#00000000',symbolColor:'#00000000'}:mode==='player'?{color:'#00000000',symbolColor:'#ffffff'}:light?{color:'#ffffff',symbolColor:'#1c1b1f'}:{color:'#121212',symbolColor:'#d0cdd6'}),height:42})};
  const setWindowButtons=(event,change)=>{const win=BrowserWindow.fromWebContents(event.sender);if(!win||win.isDestroyed())return;windowButtons.set(win,{...windowButtons.get(win),...change});paintWindowButtons(win)};
  ipcMain.handle('window:theme',(event,light)=>setWindowButtons(event,{light:Boolean(light)}));
  ipcMain.handle('window:buttons',(event,mode)=>setWindowButtons(event,{mode:['player','hidden'].includes(mode)?mode:'page'}));
  ipcMain.handle('update:state',()=>updater.state);
  ipcMain.handle('update:notes',()=>updater.notes());
  ipcMain.handle('update:check',()=>updater.check());
  ipcMain.handle('update:download',()=>updater.download());
  ipcMain.handle('update:install',()=>updater.install());
  ipcMain.handle('update:auto',(_,value)=>updater.setAuto(value));
  ipcMain.handle('downloads:list',()=>downloadManager.list());
  ipcMain.handle('downloads:add',(_,request)=>downloadManager.enqueue(request));
  ipcMain.handle('downloads:cancel',(_,id)=>downloadManager.cancel(id));
  ipcMain.handle('downloads:group',(_,action,ids=[])=>{
    if(!['cancel','resume'].includes(action))throw new Error('지원하지 않는 다운로드 작업입니다.');
    return [...new Set(Array.isArray(ids)?ids:[])].map(id=>downloadManager[action](id));
  });
  ipcMain.handle('downloads:resume',(_,id)=>downloadManager.resume(id));
  ipcMain.handle('downloads:remove',(_,id)=>downloadManager.remove(id));
  ipcMain.handle('downloads:play',(_,id)=>downloadManager.localPlayback(id));
  ipcMain.handle('downloads:open-folder',()=>{if(!downloadManager.root)throw new Error('먼저 다운로드 저장 폴더를 선택해 주세요.');return shell.openPath(downloadManager.root)});
  ipcMain.handle('downloads:root',()=>downloadManager.root);
  ipcMain.handle('downloads:choose-root',async event=>{
    const result=await dialog.showOpenDialog(BrowserWindow.fromWebContents(event.sender),{title:'다운로드 저장 폴더 선택',defaultPath:downloadManager.root,properties:['openDirectory','createDirectory']});
    return result.canceled||!result.filePaths[0]?null:downloadManager.setRoot(result.filePaths[0]);
  });
  ipcMain.handle('downloads:clear',()=>downloadManager.clear());
  // Android OpEdSkipResolver: online playback uses AniSkip only; a downloaded episode uses the AniSkip
  // timestamps saved with the download, then the local audio analyzer over other downloaded episodes.
  ipcMain.handle('oped:get', async (event, request = {}) => {
    let {title='',episode,duration,currentUrl,candidates=[],anilistId=null,malId=null,nativeTitle='',year='',audioAnalysis=true,offline=false,jobId=null,special=false}=request;if(!/^(https?|file):/i.test(currentUrl||'')||!Number.isFinite(Number(duration)))return [];
    // A special (OVA, SP) is not one of the series' numbered episodes, whose AniSkip times these would be.
    if(special&&!offline)return [];
    // 애니24 has no AniList id of its own: it is found by the original title (see ohliAnilist).
    if(!anilistId&&!malId&&nativeTitle&&!hasHangul(nativeTitle))({anilistId=null,malId=null}=await ohliAnilist(String(nativeTitle),year)||{});
    const status=message=>{if(!event.sender.isDestroyed())event.sender.send('oped:status',message)};
    if(!offline){status('AniSkip 타임스탬프 확인 중');try{return await androidOnlineSkipTimes({episode,anilistId,malId,duration})}catch{return []}}
    const saved=downloadManager.jobs.find(job=>job.id===jobId)?.skipSegments;if(Array.isArray(saved)&&saved.length)return saved;
    if(audioAnalysis===false)return [];
    return analyzeOfflineOpEd({title,episode,currentUrl,duration,candidates:candidates.filter(candidate=>candidate.localUrl),status});
  });
  ipcMain.handle('oped:clear', async () => {const cacheFile=path.join(app.getPath('userData'),'oped-fingerprint-cache.json');try{fs.unlinkSync(cacheFile)}catch(error){if(error.code!=='ENOENT')throw error}return true;});
  ipcMain.handle('media:download', async (event, url, suggestedName = 'episode.mp4') => {
    const isHls=/\.m3u8(?:$|\?)/i.test(url);if(isHls)suggestedName=suggestedName.replace(/\.[^.]+$/,'.ts');
    const result = await dialog.showSaveDialog({title:'영상 저장',defaultPath:suggestedName,filters:[{name:'Video',extensions:['mp4','mkv','webm','ts']}]});
    if (result.canceled || !result.filePath) return null;
    if(isHls){await downloadHls(url,result.filePath,event);return result.filePath;}
    const response = await fetch(url,{headers:{'User-Agent':LINKKF_UA}});
    if (!response.ok || !response.body) throw new Error(`다운로드 HTTP ${response.status}`);
    const total=Number(response.headers.get('content-length')||0);let received=0;
    const stream=Readable.fromWeb(response.body);stream.on('data',chunk=>{received+=chunk.length;if(!event.sender.isDestroyed())event.sender.send('download:progress',{received,total,percent:total?Math.round(received/total*100):null})});
    await pipeline(stream,fs.createWriteStream(result.filePath));
    return result.filePath;
  });
  ipcMain.handle('subtitle:remote', (_, url, referer = '') => {
    if (!/^https:\/\//i.test(String(url || ''))) throw new Error('올바른 자막 주소가 아닙니다.');
    return saveRemoteSubtitle(String(url), remoteTrackOptions(url, referer)).then(file => subtitleResult(file));
  });
  // The sandboxed preload has no url.pathToFileURL, so file URLs are built here.
  // The player asks Kairan, Csora and Anissia at once: the titles and season offsets they all need are looked up once.
  const subtitleSearchTitles = new Map();
  ipcMain.handle('subtitle:find', (_, source, title, episode, anime = null, options = {}) => findOnlineSubtitle(source, title, episode, anime, options));
  async function findOnlineSubtitle(source, title, episode, anime = null, options = {}) {
    // Kairan/Csora posts use Korean titles; Re:ANIME titles are resolved to Korean first (TMDB, AniList, Wikidata).
    // Korean subtitle blogs need the Korean title of English-titled sources.
    const lookupKey = JSON.stringify([title, anime?.provider || '', anime?.id || '']);
    if (!subtitleSearchTitles.has(lookupKey)) {
      subtitleSearchTitles.set(lookupKey, Promise.all([['reanime', 'animenosub', 'miruro'].includes(anime?.provider) ? koreanTitleCandidates(title, anime).catch(() => [title]) : [title], previousSeasonEpisodes(anime || {}, title).catch(() => [])]));
      setTimeout(() => subtitleSearchTitles.delete(lookupKey), 60000).unref?.();
    }
    const [titles, offsets] = await subtitleSearchTitles.get(lookupKey);
    return findCommunitySubtitleByTitles(source, titles, Number(episode), { originalTitle: anime?.title || '', offsets, maker: String(options?.maker || '') });
  }
  // Prepare only episodes without Korean subtitles. Use the same source order as playback:
  // site Japanese, Jimaku Japanese, then site English. One episode at a time.
  const preparedEpisodes = new Set(); let preparing = Promise.resolve();
  async function siteTracks(item) {
    // Re:Anime's tracks are on its player page; Miruro's come with the stream.
    if (item?.provider === 'reanime') return reanimeSubtitleTracks(item);
    if (item?.provider === 'miruro') { const stream = await resolveProviderEpisode(item); return { tracks: stream.subtitleTracks || [], referer: stream.referer || '' }; }
    return { tracks: [], referer: '' };
  }
  // The site's own tracks and, as in the player, the other sites' (all of them when the site has none, else a Korean
  // one beside them; otherSites: 플레이어 설정 > 자막 > 다른 사이트 자막 트랙도 찾기).
  async function episodeTracks(item, anime = null, otherSites = true) {
    const own = await siteTracks(item).catch(() => ({ tracks: [], referer: '' }));
    if (!otherSites || (own.tracks || []).some(isKoreanTrack)) return own;
    let other = await otherSiteTracksFor(anime || {}, item || {}).catch(() => []);
    if (![...(own.tracks || []), ...other].some(isKoreanTrack)) other = [...other, ...await koreanSiteTracksFor(anime || {}, item || {}).catch(() => [])];
    return { tracks: own.tracks?.length ? [...own.tracks, ...other.filter(isKoreanTrack)] : other, referer: own.referer || '' };
  }
  // A subtitle made ready for another episode, synced with that episode's site tracks and kept for it ("<label> (<name>)
  // · 자동 싱크"): what the episode puts on when it opens. Only by a site track (seconds, nothing downloaded) and after
  // the player's own syncs (background), so the episode playing never waits behind it; without a track the episode
  // is synced when it opens. Left as it is (and not kept) when the sync finds nothing better.
  const syncPrepared=async({item,file,assPath=null,fonts=[],from=null,name='',label,source,tracks=[],referer=''})=>{
    // Another site's track (crossSite) is timed for that site's video: no reference for this one.
    const usable=(tracks||[]).filter(track=>!track.crossSite&&!/signs|songs|s&s|forced|dubtitle|\(ai\)|\bai\b|commentary/i.test(`${track.label||''} ${track.language||''}`))
      .sort((a,b)=>Number(/full|dialog/i.test(`${b.label}`))-Number(/full|dialog/i.test(`${a.label}`))).slice(0,4);
    const references=[];for(const track of usable){try{const saved=subtitleResult(await saveRemoteSubtitle(track.url,remoteTrackOptions(track.url,referer)));if(saved?.path)references.push({path:saved.path,assPath:saved.assPath||null})}catch{}}
    if(!references.length||!file||!fs.existsSync(file))return null;
    try{
      const synced=await subtitleSync.sync({subtitlePath:file,assPath,timingPath:from,references,background:true});
      if(synced.method!=='track')return null;
      if(synced.unchanged||!synced.path)return null;
      const key=encodeURIComponent(String(item?.url||item?.token||item?.id||item?.number||''));
      return subtitleStore.save(key,{source,label:`${name?`${label} (${name})`:label} · 자동 싱크`,path:synced.path,assPath:synced.assPath||null,fonts:Array.isArray(fonts)?fonts:[],...(from?{from,fromName:name}:{})});
    }catch{return null}
  };
  ipcMain.handle('subtitle:prepare-sync',(_,request={})=>syncPrepared(request||{}));
  // sync: also sync the translation with the next episode's site track and keep it for that episode as "… · 자동 싱크",
  // so the episode opens with it (다음 화 미리 준비 > 자막과 싱크).
  ipcMain.handle('subtitle:prepare', (_, { anime = null, episode = 1, item = null, title = '', provider: asked = '', jimaku = '', sync = false, otherSites = true } = {}) => {
    // Only while 설정 > 자막 자동 번역 is on, and by the side the next episode's own translation will use, or it would not
    // pick this one up: the side that translated this episode (asked: the player takes it for the series' next ones too),
    // the local AI when it is set up, the API when 번역 API로도 다음 화 미리 번역 is on. Without one asked, 설정's: the
    // local AI when it is picked (or the API is, without a key), the API when it is picked and that switch is on.
    const settings = translator().settings(), on = ['cloud', 'local'].includes(settings.jimakuTranslate);
    const local = asked ? asked === 'local' && translator().ready('local') : settings.jimakuTranslate === 'local' ? translator().ready('local') : settings.jimakuTranslate === 'cloud' && !settings.cloudReady;
    const cloud = (asked ? asked === 'cloud' : settings.jimakuTranslate === 'cloud') && settings.cloudReady && settings.prepareNextCloud;
    const provider = !on ? '' : local ? 'local' : cloud ? 'cloud' : '';
    const key = `${anime?.provider || ''}:${anime?.id || ''}:${Number(episode) || 1}:${provider}:${jimaku}`;
    if (!anime?.id || preparedEpisodes.has(key) || !provider) return false;
    preparedEpisodes.add(key);
    preparing = preparing.then(async () => {
      if (!translator().ready(provider)) return;
      const { tracks, referer } = await episodeTracks(item, anime, otherSites !== false).catch(() => ({tracks:[],referer:''}));
      // A Korean track (the site's, another site's, a Korean site's file) is what the episode opens with: nothing to translate ahead.
      if((tracks||[]).some(isKoreanTrack))return;
      const korean=await findDownloadSubtitle({anime,title,episodeNumber:episode,episode:item||{},otherSiteTracks:otherSites!==false},null).catch(()=>null);
      if(korean&&(korean.korean||['kairan','csora','anissia','user','gemini','linkkf'].includes(korean.source)))return;
      const picked=await subtitleSource.resolve({tracks,
        getJimaku:()=>jimakuEpisodeFiles(anime,Number(episode)||1,String(jimaku||'')),
        readJimaku:file=>jimakuDownload(file,anime,Number(episode)||1),
        readTrack:async track=>subtitleResult(await saveRemoteSubtitle(track.url,remoteTrackOptions(track.url,track.referer||referer)))
      });
      if(!picked)return;
      const result=await translator().translate({ file: picked.file.path, title: String(title || ''), provider, anySide: true, context: await translationContext(anime, String(title || '')) });
      if(sync&&result?.path&&!result.failed)await syncPrepared({item,file:result.path,from:picked.file.path,name:picked.source==='jimaku'?'Jimaku':picked.value?.label||'자막',label:`${result.engine||'AI'} 번역`,source:'gemini',tracks,referer});
    }).catch(() => {});
    return true;
  });
  // Anissia makers of the playing anime, for the player menu.
  ipcMain.handle('anissia:makers', async (_, title, anime = null) => {
    // Korean subtitle blogs need the Korean title of English-titled sources.
    const titles = ['reanime', 'animenosub', 'miruro'].includes(anime?.provider) ? await koreanTitleCandidates(title, anime).catch(() => [title]) : [title];
    for (const name of titles) {
      const found = await anissiaMakers(name, anime?.title || '').catch(() => null);
      if (found) return { subject: found.anime.subject, makers: found.captions.map(item => ({ name: item.name, episode: item.episode, support: anissiaMakerSupport(item.website) })).filter((item, index, list) => list.findIndex(other => other.name === item.name) === index) };
    }
    return { subject: '', makers: [] };
  });
  ipcMain.handle('mpv:status', () => ({available:Boolean(findExecutable('mpv')),path:findExecutable('mpv')}));
  ipcMain.handle('player:fullscreen', (event,enabled) => {const win=BrowserWindow.fromWebContents(event.sender);if(win)win.setFullScreen(Boolean(enabled));return Boolean(enabled)});
  ipcMain.handle('mpv:play', (_, mediaUrl, subtitlePath, title = 'LilacAnime') => {
    const executable=findExecutable('mpv');if(!executable)throw new Error('mpv를 찾지 못했습니다. 설정에서 경로를 확인하거나 mpv를 설치하세요.');
    // What is played is an address, never an option: one starting with "--" would be read by mpv as one of its options
    // (--script=…), so only http(s) and file addresses are taken and they come after "--", which ends the options.
    const media=String(mediaUrl||'');if(!/^(?:https?|file):\/\//i.test(media))throw new Error('mpv로 재생할 수 없는 주소입니다.');
    const subtitle=subtitlePath&&fs.existsSync(String(subtitlePath))?path.resolve(String(subtitlePath)):'';
    const args=['--hwdec=auto','--force-window=yes',`--title=${String(title||'LilacAnime').replace(/[\r\n]+/g,' ').slice(0,200)}`,'--save-position-on-quit','--watch-later-options=start'];if(subtitle)args.push(`--sub-file=${subtitle}`);args.push('--',media);const child=spawn(executable,args,{detached:true,stdio:'ignore'});child.unref();return true;
  });
  ipcMain.handle('file:video', async () => {
    const result = await dialog.showOpenDialog({
      title: '재생할 영상 선택',
      properties: ['openFile'],
      filters: [{ name: 'Video', extensions: ['mp4', 'webm', 'mkv', 'm4v', 'mov'] }]
    });
    return result.canceled ? null : { path: result.filePaths[0], url: pathToFileURL(result.filePaths[0]).href };
  });
  // Copies a user-selected (or auto-matched) subtitle file and any adjacent ASS fonts into app-managed storage.
  function importLocalSubtitleFile(source) {
    const dir = path.join(app.getPath('userData'), 'subtitles', 'user', `${Date.now()}_${Math.random().toString(36).slice(2, 6)}`), copy = path.join(dir, path.basename(source));
    fs.mkdirSync(dir, { recursive: true }); fs.copyFileSync(source, copy);
    if (/\.(ass|ssa)$/i.test(source)) for (const name of fs.readdirSync(path.dirname(source)).filter(name => /\.(ttf|otf|ttc|woff2?)$/i.test(name)).slice(0, 60)) try { fs.copyFileSync(path.join(path.dirname(source), name), path.join(dir, name)); } catch { /* the ASS file still shows */ }
    return subtitleResult(copy, { originalPath: source, fileName: path.basename(source) });
  }
  ipcMain.handle('file:subtitle', async () => {
    const result = await dialog.showOpenDialog({
      title: '자막 선택',
      properties: ['openFile'],
      filters: [{ name: 'Subtitle', extensions: ['vtt', 'srt', 'ass', 'ssa', 'smi', 'sami'] }]
    });
    if (result.canceled) return null;
    return importLocalSubtitleFile(result.filePaths[0]);
  });
  ipcMain.handle('file:next-subtitle', (_, request = {}) => {
    const matched = findMatchingLocalSubtitle({
      basePath: String(request?.basePath || ''),
      fromEpisode: request?.fromEpisode ?? null,
      targetEpisode: request?.targetEpisode ?? null
    });
    return matched && fs.existsSync(matched) ? importLocalSubtitleFile(matched) : null;
  });
  // Default ASS font: the user's choice (설정 > 기본 자막 폰트) or a Korean system font,
  // since libass' bundled fallback font has no Hangul glyphs.
  ipcMain.handle('tmdb:get',()=>({key:tmdbKey()}));
  // 설정 > 연결 (WireGuard): the state, a .conf picked from disk, on/off and removal; changes are sent as wireguard:state.
  ipcMain.handle('wireguard:status',()=>wireguard.status());
  ipcMain.handle('wireguard:choose',async event=>{
    const picked=await dialog.showOpenDialog(BrowserWindow.fromWebContents(event.sender),{title:'WireGuard 설정 파일',filters:[{name:'WireGuard 설정 (.conf, .txt)',extensions:['conf','txt']},{name:'모든 파일',extensions:['*']}],properties:['openFile']});
    const file=picked.canceled?'':picked.filePaths[0];if(!file)return wireguard.status();
    if(fs.statSync(file).size>64*1024)throw new Error('WireGuard 설정 파일이 너무 커요.');
    return wireguard.load(decodeConfFile(fs.readFileSync(file)),path.basename(file));
  });
  ipcMain.handle('wireguard:enable',(_,on)=>wireguard.setEnabled(Boolean(on)));
  ipcMain.handle('wireguard:remove',()=>wireguard.remove());
  wireguard.onChange(value=>broadcast('wireguard:state',value));
  // Gemini translation of subtitle tracks (the user's own key); progress goes to the page that asked.
  ipcMain.handle('jimaku:list',(_,anime={},episode=1,preferred='')=>jimakuEpisodeFiles(anime||{},Number(episode)||1,String(preferred||'')));
  ipcMain.handle('jimaku:download',(_,file={},anime={},episode=1)=>jimakuDownload(file||{},anime||{},Number(episode)||1));
  ipcMain.handle('gemini:get',()=>translator().settings());
  // Local AI models (설정 > 자막 자동 번역): a preset is downloaded from Hugging Face with progress events, or a GGUF
  // file on this PC is added.
  ipcMain.handle('localai:install',async(_,id)=>{
    const send=value=>broadcast('localai:progress',{id,...value});
    try{await translator().local.installModel(String(id||''),(done,total)=>send({done,total}));send({finished:true})}catch(error){send({error:error.message});throw error}
    return translator().settings();
  });
  // llama.cpp itself, ahead of the first translation (설정 > 로컬 AI > 실행 환경).
  ipcMain.handle('localai:runtime-status',()=>translator().local.runtimeStatus());
  ipcMain.handle('localai:runtime-install',()=>translator().local.installRuntimes(value=>broadcast('localai:runtime-progress',value)));
  ipcMain.handle('localai:add-file',async()=>{
    const result=await dialog.showOpenDialog({title:'GGUF 모델 파일 선택',properties:['openFile'],filters:[{name:'GGUF',extensions:['gguf']}]});
    if(result.canceled||!result.filePaths[0])return null;
    const id=translator().local.addFile(result.filePaths[0]);return translator().saveSettings({localModel:id});
  });
  ipcMain.handle('localai:cancel-install',(_,id)=>{translator().local.cancelInstall(String(id||''));return true});
  ipcMain.handle('localai:model-options', (_, id, options) => { translator().local.setModelOptions(String(id || ''), options); return translator().settings(); });
  ipcMain.handle('localai:remove',(_,id)=>{translator().local.removeModel(String(id||''));return translator().settings()});
  ipcMain.handle('gemini:set',(_,value={})=>translator().saveSettings(value||{}));
  ipcMain.handle('translation:default-rules',()=>translator().defaultRules());
  // The player's run leaves (its episode changed, or its button was pressed again); downloads keep theirs.
  ipcMain.handle('subtitle:cancel',(_,id)=>{translator().cancel(Number(id)||null);return true});
  // The player jumped while its subtitle is translated: the lines from there are translated next.
  ipcMain.handle('subtitle:jump',(_,id,seconds)=>{translator().jump(Number(id)||null,Number(seconds)||0);return true});
  // playing: where the episode is (the lines from there are translated first); the lines done so far go to the player
  // as they come (translate:progress {lines}), so it shows them before the rest is translated.
  // linesKey + partial: a subtitle still being written (Whisper's): its lines are kept under linesKey so each run only
  // translates the new ones, and a partial run makes no file (the player shows its lines as they come).
  ipcMain.handle('subtitle:translate',async(event,{path:file='',title='',id=0,provider='',anime=null,playing=0,fresh=false,only=false,anySide=false,linesKey='',partial=false}={})=>{
    const resolved=path.resolve(String(file||''));
    // App subtitle files and the tracks saved with downloads.
    const savedByUser=Object.values(subtitleStore.data).some(items=>items.some(item=>item.source==='user'&&path.resolve(item.path)===resolved));
    if(!savedByUser&&![path.join(app.getPath('userData'),'subtitles'),downloadManager?.root].some(root=>root&&resolved.startsWith(root+path.sep))||!/\.vtt$/i.test(resolved)||!fs.existsSync(resolved))throw new Error('번역할 자막 파일이 없습니다.');
    const send=value=>{if(!event.sender.isDestroyed())event.sender.send('translate:progress',{id,...value})};
    const context=await translationContext(anime||{},String(title||''));
    const result=await translator().translate({file:resolved,id:Number(id)||null,title:String(title||''),provider:['cloud','gemini','local'].includes(provider)?provider:'',context,playing:Number(playing)||0,fresh:fresh===true,only:only===true,anySide:anySide===true,linesKey:String(linesKey||''),partial:partial===true,progress:(done,total)=>send({done,total}),status:text=>send({status:text}),lines:items=>send({lines:items})});
    if(result.partial)return {partial:true,engine:result.engine||'',failed:result.failed,lines:result.lines};
    return subtitleResult(result.path,{model:result.model,engine:result.engine||'',failed:result.failed,cached:result.cached,fallbackNote:result.fallbackNote||'',fallbackReason:result.fallbackReason||''});
  });
  // Several lookups at a time (TMDB answers quickly; AniList allows about 90 requests a minute).
  // A work's story in Korean from TMDB ('' when there is none; see tmdbOverview).
  ipcMain.handle('anime:overview',(_,anime={})=>tmdbOverview(anime||{}).catch(()=>''));
  // The detail page's header picture and Korean title logo ('' each when there is none; see animeArtwork).
  ipcMain.handle('anime:artwork',(_,anime={})=>animeArtwork(anime||{}).catch(()=>({banner:'',logos:[]})));
  // The detail page's extras from AniList and MAL (null when the work is not found or they do not answer).
  ipcMain.handle('anime:extras',(_,anime={})=>animeExtras(anime||{}).catch(()=>null));
  ipcMain.handle('titles:resolve',async(_,list=[])=>{
    const items=(Array.isArray(list)?list:[]).slice(0,60),results=[];let next=0;
    await Promise.all(Array.from({length:6},async()=>{while(next<items.length){const item=items[next++];results.push(await resolveDisplayTitle(item).catch(()=>({key:`${item.provider||'jikan'}:${item.id??item.mal_id}`,ko:'',en:''})))}}));
    return results;
  });
  ipcMain.handle('titles:variants',(_,query)=>titleSearchVariants(query).catch(()=>[]));
  ipcMain.handle('catalog:search-korean',(_,provider,query)=>searchCatalogIndex(String(provider||''),String(query||'')).catch(()=>[]));
  ipcMain.handle('catalog:activate',(_,provider)=>{
    activeCatalogSource=String(provider||'');
    if(CATALOGS[activeCatalogSource]){const index=catalogIndex(activeCatalogSource);if(!index.items.length||index.status==='idle')index.status='catalog';buildCatalogIndexes().catch(()=>{})}
    return catalogIndexState();
  });
  ipcMain.handle('catalog-index:state',()=>catalogIndexState());
  ipcMain.handle('tmdb:set',async(_,value='')=>{
    const key=String(value||'').trim();
    if(key)await tmdbFetch('/configuration',{},{key});
    fs.writeFileSync(tmdbSettingsFile(),JSON.stringify({key}),'utf8');koreanTitleCache.clear();for(const [name,entry] of Object.entries(displayTitleStore()))if(!entry.ko||!entry.en)delete displayTitleStore()[name];saveDisplayTitles();
    if(key)buildCatalogIndexes().catch(()=>{});
    return {key};
  });
  ipcMain.handle('font:default', (_, choice = '기본체', customPath = '') => {
    const windir = process.env.WINDIR || 'C:\\Windows', system = name => path.join(windir, 'Fonts', name), user = name => path.join(process.env.LOCALAPPDATA || '', 'Microsoft', 'Windows', 'Fonts', name);
    const presets = { '기본체': [system('malgun.ttf')], '나눔고딕': [system('NanumGothic.ttf'), user('NanumGothic.ttf')], '명조체': [system('batang.ttc'), system('NanumMyeongjo.ttf'), user('NanumMyeongjo.ttf')] };
    let fallback = [system('malgun.ttf'), system('gulim.ttc')];
    if (process.platform === 'darwin') {
      const mac = name => ['/Library/Fonts', path.join(app.getPath('home'), 'Library', 'Fonts')].map(dir => path.join(dir, name));
      presets['기본체'] = ['/System/Library/Fonts/AppleSDGothicNeo.ttc'];
      presets['나눔고딕'] = [...mac('NanumGothic.ttf'), ...mac('NanumGothic.ttc')];
      presets['명조체'] = [...mac('NanumMyeongjo.ttf'), '/System/Library/Fonts/Supplemental/AppleMyungjo.ttf'];
      fallback = ['/System/Library/Fonts/AppleSDGothicNeo.ttc'];
    }
    if (process.platform === 'linux') {
      // Where the distributions put Noto CJK and Nanum (Debian/Ubuntu, Fedora, Arch), and the person's own fonts.
      const dirs = ['/usr/share/fonts/opentype/noto', '/usr/share/fonts/noto-cjk', '/usr/share/fonts/google-noto-cjk', '/usr/share/fonts/google-noto-sans-cjk-fonts', '/usr/share/fonts/google-noto-serif-cjk-fonts', '/usr/share/fonts/truetype/nanum', '/usr/share/fonts/nanum', '/usr/share/fonts/naver-nanum', '/usr/share/fonts/TTF', path.join(app.getPath('home'), '.local', 'share', 'fonts'), path.join(app.getPath('home'), '.fonts')];
      const linux = (...names) => names.flatMap(name => dirs.map(dir => path.join(dir, name)));
      presets['기본체'] = linux('NotoSansCJK-Regular.ttc', 'NotoSansCJKkr-Regular.otf', 'NotoSansKR-Regular.otf', 'NanumGothic.ttf');
      presets['나눔고딕'] = linux('NanumGothic.ttf', 'NanumGothic.ttc');
      presets['명조체'] = linux('NanumMyeongjo.ttf', 'NotoSerifCJK-Regular.ttc', 'NotoSerifCJKkr-Regular.otf');
      fallback = linux('NotoSansCJK-Regular.ttc', 'NanumGothic.ttf', 'UnDotum.ttf');
    }
    const candidates = [customPath, ...(presets[choice] || []), ...fallback].filter(Boolean);
    // libass picks its fallback font by family name, so the real family name is read from the font file.
    for (const file of candidates) {
      if (!/\.(ttf|otf|ttc)$/i.test(file) || !fs.existsSync(file)) continue;
      try { const data = fs.readFileSync(file), family = fontFamilyName(data); if (family) return { name: path.basename(file), family, data }; } catch { /* try next */ }
    }
    return null;
  });
  ipcMain.handle('file:font', async () => {
    const result = await dialog.showOpenDialog({ title: '기본 자막 폰트 선택', properties: ['openFile'], filters: [{ name: 'Font', extensions: ['ttf', 'otf', 'ttc'] }] });
    return result.canceled ? null : result.filePaths[0];
  });
  ipcMain.handle('open:external', (_, url) => {
    if (/^https:\/\//i.test(url)) return shell.openExternal(ohliLive(reanimeLive(url)));
  });
  // 스크린샷 (P): the frame on screen as a PNG in 사진\LilacAnime. The page hands over the frame at the video's own
  // size; a video it cannot read (another site's file without CORS) is taken from the window instead (rect: where the
  // picture is, the controls hidden by then).
  ipcMain.handle('player:screenshot', async (event, { data = '', rect = null, name = '' } = {}) => {
    let png = /^data:image\/png;base64,/.test(data) ? Buffer.from(data.slice(data.indexOf(',') + 1), 'base64') : null;
    if (!png && rect) png = (await event.sender.capturePage({ x: Math.round(rect.x), y: Math.round(rect.y), width: Math.max(1, Math.round(rect.width)), height: Math.max(1, Math.round(rect.height)) })).toPNG();
    if (!png?.length) throw new Error('화면을 찍지 못했습니다.');
    const dir = path.join(app.getPath('pictures'), 'LilacAnime');
    fs.mkdirSync(dir, { recursive: true });
    const base = String(name || 'LilacAnime').normalize('NFKC').replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').replace(/[. ]+$/g, '').trim().slice(0, 150) || 'LilacAnime';
    let file = path.join(dir, `${base}.png`);
    for (let n = 2; fs.existsSync(file); n++) file = path.join(dir, `${base} (${n}).png`);
    fs.writeFileSync(file, png);
    return { path: file, folder: dir };
  });
  if(process.env.LILAC_SMOKE_REANIME==='1'){
    try{
      const result=await resolveProviderEpisode({provider:'reanime',url:`${REANIME_WEB}/watch/attack-on-titan-p9y2p9?ep=1`,number:1,anilistId:16498});
      const manifestResponse=await fetch(result.url);const manifest=await manifestResponse.text();
      if(!manifestResponse.ok||!manifest.startsWith('#EXTM3U'))throw new Error(`복호화 프록시 manifest 검증 실패 (${manifestResponse.status}) ${manifest.slice(0,120)}`);
      const playerTest=new BrowserWindow({show:false,webPreferences:{contextIsolation:false,nodeIntegration:false}});
      await playerTest.loadFile(path.join(__dirname,'..','src','index.html'));
      const hlsResult=await playerTest.webContents.executeJavaScript(`new Promise(resolve=>{const video=document.getElementById('video');const hls=new Hls({enableWorker:true});let manifest={},codecs={},lastFrag='';const timer=setTimeout(()=>{hls.destroy();resolve({ok:false,error:'renderer timeout',manifest,codecs,lastFrag})},60000);hls.on(Hls.Events.MANIFEST_PARSED,()=>{manifest={levels:hls.levels.map(x=>({audioCodec:x.audioCodec,videoCodec:x.videoCodec,width:x.width,height:x.height})),audioTracks:hls.audioTracks.map(x=>({name:x.name,lang:x.lang,audioCodec:x.audioCodec}))}});hls.on(Hls.Events.BUFFER_CODECS,(_,data)=>{for(const [k,v] of Object.entries(data))if(v&&v.codec)codecs[k]={codec:v.codec,container:v.container,levelCodec:v.levelCodec}});hls.on(Hls.Events.FRAG_BUFFERED,(_,data)=>{lastFrag=data.frag?.type;if(codecs.audio&&codecs.video){clearTimeout(timer);const out={ok:true,manifest,codecs,fragType:lastFrag,muted:video.muted,volume:video.volume,audioTracks:video.audioTracks?.length??null};hls.destroy();resolve(out)}});hls.on(Hls.Events.ERROR,(_,data)=>{if(data.fatal){clearTimeout(timer);hls.destroy();resolve({ok:false,error:data.details||data.type,manifest,codecs})}});hls.loadSource(${JSON.stringify(result.url)});hls.attachMedia(video)})`,true);
      if(!hlsResult?.ok)throw new Error(`HLS.js 실제 세그먼트 검증 실패: ${hlsResult?.error||'unknown'}`);
      playerTest.destroy();
      console.log(`LILAC_SMOKE_OK ${JSON.stringify({url:result.url,subtitle:Boolean(result.subtitleUrl),subtitleTracks:(result.subtitleTracks||[]).map(x=>x.label),manifest:true,fragment:true,hls:hlsResult})}`);
    }catch(error){console.error(`LILAC_SMOKE_FAILED ${error.stack||error.message}`);process.exitCode=1}
    app.quit();return;
  }
  startupComplete = true;
  // With 이 앱만 WireGuard로 연결 on, the tunnel is opened first (8 s at most): the home's lists are asked through it.
  routeSession(session.defaultSession);
  if(wireguard.proxyUrl())await Promise.race([wireguard.start(),new Promise(resolve=>setTimeout(resolve,8000))]);
  createWindow();
  // Installed builds check GitHub releases shortly after launch; dev runs use the settings button.
  // At start and every 3 hours while the app stays open.
  // The selected source's catalog index refreshes in the background (started by the page, see catalog:activate).
  setInterval(()=>buildCatalogIndexes().catch(()=>{}),6*60*60*1000).unref?.();
  if(app.isPackaged){setTimeout(()=>updater.check({scheduled:true}),5000);setInterval(()=>updater.check({scheduled:true}),3*60*60*1000).unref?.()}
  app.on('activate', () => desktopState.show());
}).catch(error => {
  startupComplete = false;
  console.error('LilacAnime startup failed:', error);
  let log = '';
  try {
    log = path.join(app.getPath('userData'), 'startup-error.log');
    fs.mkdirSync(path.dirname(log), { recursive: true });
    fs.appendFileSync(log, `${new Date().toISOString()}\n${error.stack || error}\n\n`, 'utf8');
  } catch { /* the error dialog is still available when userData cannot be written */ }
  dialog.showErrorBox('LilacAnime 시작 오류', `앱 초기화에 실패했습니다.\n${error.message || error}${log ? `\n\n오류 기록: ${log}` : ''}`);
  app.quit();
});

app.on('before-quit', () => { desktopState?.beforeQuit();wireguard.stop();subtitleSync?.stop();whisper?.stop();downloadManager?.shutdown();closeFlixProxy(); subtitleTranslator?.local?.stop(); updater?.installOnQuit(); });
app.on('window-all-closed', () => { if (process.env.LILAC_SMOKE_REANIME==='1'||desktopState?.settings().trayEnabled&&!desktopState.quitting)return;if (process.platform !== 'darwin') app.quit(); });
