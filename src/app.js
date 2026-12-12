// The video and its subtitle layer move into the mini player window (another document) and back, so they are
// looked up once and kept.
const pinnedElements=new Map();
const $ = s => { if(s==='#video'||s==='#videoStage'){if(!pinnedElements.has(s))pinnedElements.set(s,document.querySelector(s));return pinnedElements.get(s)} return document.querySelector(s); };
const $$ = s => [...document.querySelectorAll(s)];
const SPEED_OPTIONS=[.1,.25,.5,.75,1,1.25,1.5,1.75,2,3,4];
const store = {
  get(key, fallback = []) { try { return JSON.parse(localStorage.getItem(key)) ?? fallback; } catch { return fallback; } },
  set(key, value) { localStorage.setItem(key, JSON.stringify(value)); if (key === 'library' || key === 'history') window.deviceSyncChanged?.(key); }
};
const state = { season: [], top: [], library: store.get('library'), history: store.get('history'), downloads:[], source: localStorage.getItem('contentSource') || 'reanime', catalogOffset:36, catalogTotal:null, catalogLoading:false, catalogDone:false };
let hlsPlayer = null;
let skipSegments = [];
let activeSkip = null;
let activeSkipKey = null;
let opEdAnalysisKey = null;
let currentSubtitlePath = null;
let viewBeforePlayer = 'home';
// Leaving the player goes back to where it was opened from (GitHub issue #16): the page's scroll position, and the
// anime's page with its episode list when an episode was played from there.
let scrollBeforePlayer = 0;
let detailBeforePlayer = null;
let controlsTimer = null;
let playerWindowFullscreen = false;
let currentHistoryKey = null;
let currentPlaybackContext = {};
let playbackRequestId = 0;
let pendingResumeProgress = 0;
let pendingResumeSeconds = null;

// 설정 > 작품 제목 표시 (한국어 / 영어). Missing names are looked up in the background (main process: TMDB →
// AniList → Wikidata for Korean) and the titles on screen are updated in place when they arrive.
const displayTitles=new Map(),titleAnime=new Map(),pendingTitles=new Map();let titleTimer=null;
const START_VIEWS=['home','all','history','library'];function startView(){const value=localStorage.getItem('startView');return START_VIEWS.includes(value)?value:'home'}
function titleLanguage(){return localStorage.getItem('titleLanguage')==='en'?'en':'ko'}
function animeTitleKey(a){return `${a?.provider||'jikan'}:${a?.id??a?.mal_id}`}
function titleOf(a) {
  if(!a)return '제목 없음';
  const key=animeTitleKey(a),hangul=value=>/[가-힣]/.test(value||''),known=displayTitles.get(key)||{};
  const ko=[a.title,known.ko].find(hangul)||'',en=[a.title_english,a.title,known.en].find(value=>value&&!hangul(value))||'';
  const wanted=titleLanguage()==='en'?en:ko;
  if(!wanted&&!displayTitles.has(key)&&(a.title||a.title_english)){titleAnime.set(key,a);pendingTitles.set(key,{provider:a.provider,id:a.id,mal_id:a.mal_id,title:a.title||a.title_english,title_english:a.title_english||'',title_japanese:a.title_japanese||'',anilistId:a.anilistId||null,malId:a.malId||null});clearTimeout(titleTimer);titleTimer=setTimeout(resolvePendingTitles,200)}
  return (titleLanguage()==='en'?(en||ko):(ko||en))||a.title||a.title_japanese||'제목 없음';
}
// Six lookups at a time, each title put on screen as soon as it is found: one slow title (searched on through AniList
// and Wikidata) does not hold back the others.
async function resolvePendingTitles(){
  const batch=[...pendingTitles.values()];pendingTitles.clear();if(!batch.length)return;
  // Marked first so a miss is not requested again this session.
  batch.forEach(item=>displayTitles.set(animeTitleKey(item),displayTitles.get(animeTitleKey(item))||{}));
  let next=0;
  await Promise.all(Array.from({length:Math.min(6,batch.length)},async()=>{
    while(next<batch.length){
      const results=await window.lilac.resolveTitles([batch[next++]]).catch(()=>[]);
      for(const result of results)displayTitles.set(result.key,{ko:result.ko||'',en:result.en||''});
      if(results.length)refreshTitleElements(results.map(result=>result.key));
    }
  }));
}
function refreshTitleElements(keys=null){
  $$('[data-title-for]').forEach(el=>{const key=el.dataset.titleFor;if(keys&&!keys.includes(key))return;const a=titleAnime.get(key);if(a)el.textContent=titleOf(a)});
  if(!keys||(currentPlaybackContext?.anime&&keys.includes(animeTitleKey(currentPlaybackContext.anime))))updatePlayerTitle();
}
// A saved item's title in the current language; items without anime info keep the name they were saved with.
function storedTitle(item){return item?.anime&&(item.anime.title||item.anime.title_english)?titleOf(item.anime):(item?.subtitleTitle||item?.title||String(item?.name||'').split(' · ')[0]||'제목 없음')}
// The player heading ("제목 · N화") follows the setting while an anime is playing.
function updatePlayerTitle(){const context=currentPlaybackContext||{},episode=context.episode;if(!context.anime||!episode||!$('#playerTitle'))return;$('#playerTitle').textContent=`${titleOf(context.anime)} · ${episode.name||episode.number||1}화`}
function titleAttr(a){const key=animeTitleKey(a);titleAnime.set(key,a);return `data-title-for="${escapeHtml(key)}"`}
function nearbyEpisodes(episodes,current){
  const others=(episodes||[]).filter(ep=>episodeRef(ep)!==episodeRef(current));
  const training=[1,2,3,4,5].map(number=>others.find(ep=>episodeNumberOf(ep)===number)).filter(Boolean);
  const fallback=others.slice().sort((a,b)=>Math.abs((episodeNumberOf(a)||0)-(episodeNumberOf(current)||0))-Math.abs((episodeNumberOf(b)||0)-(episodeNumberOf(current)||0)));
  return [...new Map([...training,...fallback].map(ep=>[episodeRef(ep),ep])).values()].slice(0,5);
}
// An address inside style="background-image:url('…')": the characters that would end the url(), the attribute or the
// tag are percent-encoded (an address from a source's page is not ours to trust).
function cssUrl(value){return String(value||'').replace(/["'<>\\()\s]/g,c=>'%'+c.charCodeAt(0).toString(16).padStart(2,'0'))}
function imageOf(a) { return a.images?.webp?.large_image_url || a.images?.jpg?.large_image_url || ''; }
async function displayImage(url){if(!url)return '';try{return await window.lilac.coverData(url)}catch{return url}}
// The last picture asked for wins: one still loading does not replace a later one (the spotlight's banner).
async function setBackgroundImage(element,url){if(!element||!url)return;element.dataset.backgroundFor=url;const resolved=await displayImage(url);if(element.isConnected&&element.dataset.backgroundFor===url)element.style.backgroundImage=`url(${JSON.stringify(resolved)})`}
async function setImageSource(element,url){if(!element||!url)return;const resolved=await displayImage(url);if(element.isConnected)element.src=resolved}
function normalize(a) { return { provider:a.provider,id:a.id,mal_id:a.mal_id,title:a.title,title_english:a.title_english,title_japanese:a.title_japanese,images:a.images,score:a.score,year:a.year,type:a.type,episodes:a.episodes,status:a.status,synopsis:a.synopsis,genres:a.genres,season:a.season,aired:a.aired,availableEpisodes:a.availableEpisodes,totalEpisodes:a.totalEpisodes,updatedAt:a.updatedAt,studios:a.studios,trailer:a.trailer,url:a.url,canWatch:a.canWatch,subbed:a.subbed,dubbed:a.dubbed,anilistId:a.anilistId||null,malId:a.malId||null,seriesTagIds:a.seriesTagIds||[] }; }
function saved(id) { return state.library.some(x => x.mal_id === id); }
function playLabel(text){return `<svg class="play-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M7 4.5v15l12.5-7.5Z"/></svg><span>${escapeHtml(text)}</span>`}
function heartIcon(){return '<svg class="library-heart-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M20.5 9c0 5-8.5 10-8.5 10S3.5 14 3.5 9A4.5 4.5 0 0 1 12 7a4.5 4.5 0 0 1 8.5 2Z"/></svg>'}
function downloadIcon(type='download'){const paths={download:'<path d="M12 3v11m0 0 4-4m-4 4-4-4M5 19h14"/>',offline:'<path d="M12 4v9m0 0 3.5-3.5M12 13 8.5 9.5M6.5 19h11a3.5 3.5 0 0 0 .4-7A6 6 0 0 0 6.4 10.5 4.25 4.25 0 0 0 6.5 19Z"/>',close:'<path d="m7 7 10 10M17 7 7 17"/>',delete:'<path d="M5 7h14M9 7V4h6v3m-8 0 1 13h8l1-13M10 11v5m4-5v5"/>',play:'<path d="m8 5 11 7-11 7Z"/>',retry:'<path d="M5 8V4m0 4h4M6 7a7 7 0 1 1-1 8"/>'};return `<svg class="download-icon" viewBox="0 0 24 24" aria-hidden="true">${paths[type]||paths.download}</svg>`}
function updateLibraryButton(button,isSaved,withLabel=true){if(!button)return;button.classList.toggle('saved',isSaved);button.innerHTML=`${heartIcon()}${withLabel?'<span>내 목록</span>':''}`;button.setAttribute('aria-label',isSaved?'내 목록에서 삭제':'내 목록에 추가')}
// Cards shown outside the home lists (related works, schedule, filters) must still open.
const knownAnime=new Map();
function rememberAnime(a){if(a?.mal_id!=null&&!knownAnime.has(String(a.mal_id)))knownAnime.set(String(a.mal_id),a);return a}
function animeById(id) { return [...(state.current||[]),...(state.airing||[]),...state.season,...state.top,...state.library].find(x=>String(x.mal_id)===String(id))||knownAnime.get(String(id)); }
// Asking before an action: the browser's own confirm box is not used, as on Windows that native box leaves the page unable to take
// typing (the search box ignores keys) until the window loses and regains focus (GitHub issue #16).
function askConfirm(message,{title='확인',ok='확인',danger=false}={}){
  const dialog=$('#confirmDialog'),okButton=$('#confirmOk');$('#confirmTitle').textContent=title;$('#confirmText').textContent=message;
  okButton.textContent=ok;okButton.className=danger?'changelog-secondary danger-text':'primary';dialog.returnValue='';dialog.showModal();(danger?$('#confirmCancel'):okButton).focus();
  return new Promise(resolve=>dialog.addEventListener('close',()=>resolve(dialog.returnValue==='ok'),{once:true}));
}
function toast(message) { const el=$('#toast'); el.textContent=message; el.classList.add('show'); clearTimeout(toast.t); toast.t=setTimeout(()=>el.classList.remove('show'),2200); }

// 설정 > 재생 시작 화면 (GitHub issue #1): full screen, or the app window as it is. Going on to another episode inside
// the player keeps the size it has now.
function enterPlayer(){const already=$('.view.active')?.id==='playerView';switchView('player');if(!already)playerWindowFullscreen=(localStorage.getItem('playerStart')||'fullscreen')!=='window';setPlayerWindowed();window.lilac.setPlayerFullscreen(playerWindowFullscreen)}
function switchView(name) {
  if(name!=='player'&&typeof finishSpaceHold==='function')finishSpaceHold(false);
  const current=$('.view.active')?.id?.replace(/View$/,''),main=document.querySelector('main');
  if(name==='player'&&current&&current!=='player'){viewBeforePlayer=current;scrollBeforePlayer=main.scrollTop}
  document.body.classList.toggle('player-mode',name==='player');
  $$('.view').forEach(v => v.classList.toggle('active', v.id === `${name}View`));
  $$('.nav').forEach(n => n.classList.toggle('active', n.dataset.view === name));
  if (name === 'library') renderLibrary();
  if (name === 'all') loadFullCatalog();
  if (name === 'history') renderHistory();
  // Where the local model last ran changes with each translation.
  if (name === 'settings') {window.lilac.geminiSettings().then(value=>{translationSettings=value||translationSettings;renderLocalAi(value)}).catch(()=>{});renderLocalRuntime();renderSubtitleCache()}
  // The page under the player is hidden, so its scroll position is lost meanwhile and is put back on the way out.
  if(name!=='player'){if(current==='player'&&name===viewBeforePlayer)main.scrollTop=scrollBeforePlayer;else main.scrollTo({top:0,behavior:'smooth'})}
}
// An anime's page is closed for the player (it would sit above it), its contents kept: the episode page, tab and
// scroll position are all still there when it is shown again.
function closeDetailForPlayer(){const dialog=$('#detailDialog');if(!dialog.open)return;detailBeforePlayer={token:openDetail.token,scroll:$('#detailContent').scrollTop};dialog.close()}
function reopenDetailAfterPlayer(){
  const saved=detailBeforePlayer,dialog=$('#detailDialog');detailBeforePlayer=null;
  if(!saved||saved.token!==openDetail.token||dialog.open)return;
  $$('#detailContent .episode-section').forEach(section=>section.refreshWatched?.());
  dialog.showModal();$('#detailContent').scrollTop=saved.scroll;openDetail.refresh?.();
}

function card(a) {
  rememberAnime(a);const el=document.createElement('article'); el.className='anime-card'; el.dataset.id=a.mal_id;
  el.innerHTML=`<div class="poster"><button class="heart ${saved(a.mal_id)?'saved':''}" title="내 목록">${heartIcon()}</button>${a.score?`<span class="score">★ ${escapeHtml(String(a.score))}</span>`:''}</div><h3 ${titleAttr(a)}>${escapeHtml(titleOf(a))}</h3><p>${escapeHtml([a.year,a.type,LilacAnimeMeta.episodeLabel(a)].filter(Boolean).join(' · '))}</p>`;
  setBackgroundImage(el.querySelector('.poster'),imageOf(a));
  // The whole card opens the anime (its title and facts too, the row in 인기 순위), with Enter or Space as well.
  el.tabIndex=0;el.setAttribute('role','button');el.setAttribute('aria-label',titleOf(a));
  el.addEventListener('click', e => { if(!e.target.closest('.heart')) openDetail(a.mal_id); });
  el.addEventListener('keydown', e => { if((e.key==='Enter'||e.key===' ')&&e.target===el){e.preventDefault();openDetail(a.mal_id)} });
  // Pointing at (or focusing) a card starts its detail page's artwork, so the page usually opens with it.
  for(const type of ['pointerenter','focus'])el.addEventListener(type,()=>readyArtwork(a),{once:true});
  // Resting on it a moment also asks for its details (kept 5 minutes in main, see provider:detail), so a click opens
  // the page at once; sweeping across the cards asks for none.
  if(/^(animenosub|reanime|miruro|ohli24|linkani):/.test(String(a.mal_id))){
    let rest=0;const ask=()=>{clearTimeout(rest);rest=setTimeout(()=>{rest=-1;window.lilac.providerDetail(a).catch(()=>{})},120)};
    el.addEventListener('pointerenter',()=>{if(rest!==-1)ask()});el.addEventListener('focus',()=>{if(rest!==-1)ask()});el.addEventListener('pointerleave',()=>{if(rest!==-1)clearTimeout(rest)});
  }
  el.querySelector('.heart').addEventListener('click', e => { e.stopPropagation(); toggleLibrary(a, e.currentTarget); });
  return el;
}

function renderCards(target, items) { const el=$(target); el.classList.remove('loading-cards'); el.replaceChildren(...items.map(card)); }
function toggleLibrary(a, button) {
  if(saved(a.mal_id)){state.library=state.library.filter(x=>x.mal_id!==a.mal_id);updateLibraryButton(button,false,!button?.classList.contains('heart'));toast('내 목록에서 삭제했어요.');}
  else{state.library.unshift({...normalize(a),savedAt:Date.now()});updateLibraryButton(button,true,!button?.classList.contains('heart'));toast('내 목록에 추가했어요.');}
  store.set('library',state.library); renderLibrary();
}
function downloadStatusText(job){if(job.missing)return '영상 파일을 찾을 수 없어요 · 옮겼다면 위의 "저장 폴더 바꾸기"로 그 폴더를 골라 주세요';return job.status==='completed'?job.stage==='subtitle'?'다운로드 완료 · 자막 찾는 중':job.stage==='translate'?`다운로드 완료 · 자막 트랙 번역 중 (${job.translateProgress||''})`:job.subtitlePath?'다운로드 완료 · 자막 포함':'다운로드 완료':job.status==='downloading'?`${job.progress||0}% 다운로드 중`:job.status==='resolving'?'영상 주소 확인 중':job.status==='queued'?'대기 중':job.status==='paused'?'일시 중지':job.status==='failed'?`실패 · ${job.error||'다시 시도해 주세요'}`:job.status}
// Titles saved with a download fill in for lookups that are unavailable offline.
function seedDownloadTitles(){for(const job of state.downloads){const titles=job.displayTitles;if(!job.anime||!titles||!(titles.ko||titles.en))continue;const key=animeTitleKey(job.anime),known=displayTitles.get(key);if(!known?.ko&&!known?.en)displayTitles.set(key,{ko:titles.ko||'',en:titles.en||''})}}
// A downloaded episode playing now is let go first: Windows keeps an open file, so its video stayed on disk.
async function removeDownload(job){
  if(currentPlaybackContext.offline&&currentPlaybackContext.episode&&jobByRef(episodeRef(currentPlaybackContext.episode))?.id===job.id){const video=$('#video');if(hlsPlayer){hlsPlayer.destroy();hlsPlayer=null}video.pause();video.removeAttribute('src');video.load();clearSubtitle();await new Promise(resolve=>setTimeout(resolve,300))}
  return window.lilac.removeDownload(job.id);
}
// One episode's card (inside its series' group: nested, without the poster).
function downloadCard(job,nested=false){const el=document.createElement('article');el.className=`download-card${job.missing?' missing':''}${nested?' nested':''}`;const cover=job.posterUrl||job.image;el.innerHTML=`<div class="download-cover"${cover?` style="background-image:url('${cssUrl(cover)}')"`:''}></div><div class="download-copy">${nested?`<b>${escapeHtml(jobEpisodeText(job))}</b><span>${escapeHtml(downloadStatusText(job))}</span>`:`<b ${job.anime?titleAttr(job.anime):''}>${escapeHtml(storedTitle(job))}</b><span>${escapeHtml(jobEpisodeText(job))} · ${escapeHtml(downloadStatusText(job))}</span>`}<div class="download-progress"><i style="width:${job.status==='completed'?100:job.progress||0}%"></i></div></div><div class="download-actions">${job.status==='completed'?`<button data-action="play">${downloadIcon('play')}<span>재생</span></button>`:job.status==='paused'||job.status==='failed'?`<button data-action="resume">${downloadIcon('retry')}<span>다시 시작</span></button>`:`<button data-action="cancel">${downloadIcon('close')}<span>중지</span></button>`}<button class="danger" data-action="remove">${downloadIcon('delete')}<span>삭제</span></button></div>`;el.querySelector('[data-action="play"]')?.addEventListener('click',async()=>{if(job.episode){resolveIntoPlayer(()=>window.lilac.playDownload(job.id),`${storedTitle(job)} · ${jobEpisodeText(job)}`,{episode:job.episode,subtitleTitle:job.title,image:job.posterUrl||job.image,anime:job.anime,resolveKind:job.resolveKind,seriesEpisodes:downloadedSeries(job)},job.title,Number(job.episodeNumber)||1);return}try{const local=await window.lilac.playDownload(job.id),seriesEpisodes=downloadedSeries(job);play(local.url,`${job.title} · ${jobEpisodeText(job)}`,{episode:job.episode,subtitleTitle:job.title,image:job.posterUrl||job.image,offline:true,anime:job.anime,resolveKind:job.resolveKind,seriesEpisodes});if(local.subtitleUrl)attachSubtitle(local.subtitleUrl,local.subtitleLabel||'다운로드 자막',{assUrl:local.subtitleAss?.url||null,assPath:local.subtitleAss?.path||null,fonts:local.subtitleAss?.fonts||[]})}catch(e){toast(e.message)}});el.querySelector('[data-action="cancel"]')?.addEventListener('click',()=>window.lilac.cancelDownload(job.id));el.querySelector('[data-action="resume"]')?.addEventListener('click',()=>window.lilac.resumeDownload(job.id));el.querySelector('[data-action="remove"]')?.addEventListener('click',()=>removeDownload(job));return el}
// Episodes of one anime are one card ("장송의 프리렌 · 3개 회차"), opened by a click to show each episode; an anime with a
// single episode keeps its own card. Groups come in the order of their latest change, episodes by number.
const openDownloadGroups=new Set();
const downloadGroupKey=job=>String(job.anime?.mal_id||job.anime?.id||job.title||job.id);
function episodeRanges(numbers){const sorted=[...new Set(numbers.map(Number).filter(Number.isFinite))].sort((a,b)=>a-b),parts=[];for(let i=0;i<sorted.length;){let j=i;while(j+1<sorted.length&&sorted[j+1]===sorted[j]+1)j++;parts.push(j>i+1?`${sorted[i]}~${sorted[j]}`:j>i?`${sorted[i]}, ${sorted[j]}`:String(sorted[i]));i=j+1}return parts.join(', ')}
function downloadGroupCard(key,jobs){
  const group=document.createElement('div'),open=openDownloadGroups.has(key),first=jobs[0],cover=jobs.find(job=>job.posterUrl)?.posterUrl||first.image;
  const done=jobs.filter(job=>job.status==='completed'&&!job.missing).length,active=jobs.filter(job=>['downloading','resolving','queued'].includes(job.status)),stopped=jobs.filter(job=>['paused','failed'].includes(job.status)).length,missing=jobs.filter(job=>job.missing).length;
  const numbered=jobs.filter(job=>!job.episodeLabel),summary=[[numbered.length&&`${episodeRanges(numbered.map(job=>job.episodeNumber))}화`,...jobs.filter(job=>job.episodeLabel).map(job=>job.episodeLabel)].filter(Boolean).join(', '),done&&`${done}개 저장됨`,active.length&&`${active.length}개 받는 중`,stopped&&`${stopped}개 멈춤`,missing&&`${missing}개 파일 없음`].filter(Boolean).join(' · ');
  const progress=Math.round(jobs.reduce((sum,job)=>sum+(job.status==='completed'?100:job.progress||0),0)/jobs.length);
  group.className=`download-group${open?' open':''}`;
  group.innerHTML=`<article class="download-card download-group-card"><div class="download-cover"${cover?` style="background-image:url('${cssUrl(cover)}')"`:''}></div><div class="download-copy"><b ${first.anime?titleAttr(first.anime):''}>${escapeHtml(storedTitle(first))} <small>${jobs.length}개 회차</small></b><span>${escapeHtml(summary)}</span><div class="download-progress"><i style="width:${progress}%"></i></div></div><div class="download-actions">${active.length?`<button data-group-action="cancel">${downloadIcon('close')}<span>전체 중지</span></button>`:''}${stopped?`<button data-group-action="resume">${downloadIcon('retry')}<span>이어 받기</span></button>`:''}<button class="danger" data-group-action="remove">${downloadIcon('delete')}<span>전체 삭제</span></button><button class="download-group-toggle" aria-expanded="${open}" aria-label="회차 목록 ${open?'접기':'펼치기'}"><svg viewBox="0 0 24 24"><path d="m6 9 6 6 6-6"/></svg></button></div></article><div class="download-group-episodes"></div>`;
  // The whole list is drawn again: the group's card is kept where it was on screen (its group may have moved meanwhile).
  group.dataset.groupKey=key;
  const head=group.querySelector('.download-group-card'),toggle=()=>{
    const top=head.getBoundingClientRect().top;
    open?openDownloadGroups.delete(key):openDownloadGroups.add(key);renderDownloads();
    const card=document.querySelector(`#downloadList > [data-group-key="${CSS.escape(key)}"] > .download-group-card`),main=card?.closest('main');if(main)main.scrollTop+=card.getBoundingClientRect().top-top};
  head.onclick=event=>{if(!event.target.closest('[data-group-action]'))toggle()};
  for(const button of head.querySelectorAll('[data-group-action]'))button.onclick=async event=>{
    event.stopPropagation();const action=button.dataset.groupAction;
    if(action==='remove'&&!await askConfirm(`${storedTitle(first)}의 다운로드 ${jobs.length}개를 모두 삭제할까요?\n저장한 영상과 자막도 함께 삭제됩니다.`,{title:'다운로드 전체 삭제',ok:'전체 삭제',danger:true}))return;
    button.disabled=true;
    try{if(action==='remove')await Promise.all(jobs.map(removeDownload));else await window.lilac.controlDownloads(action,jobs.filter(job=>(action==='cancel'?['queued','resolving','downloading']:['paused','failed']).includes(job.status)).map(job=>job.id))}catch(error){toast(`다운로드 작업에 실패했습니다: ${ipcMessage(error)}`)}finally{button.disabled=false}
  };
  if(open)group.querySelector('.download-group-episodes').replaceChildren(...jobs.map(job=>downloadCard(job,true)));
  return group;
}
function renderDownloads(){seedDownloadTitles();const list=$('#downloadList'),completed=state.downloads.filter(x=>x.status==='completed').length;$('#downloadCount').textContent=String(completed);
  const groups=new Map();for(const job of state.downloads){const key=downloadGroupKey(job);if(!groups.has(key))groups.set(key,[]);groups.get(key).push(job)}
  // The list is drawn again on every change, and a series moves to the top when one of its episodes starts or finishes:
  // the first series on screen is kept where it was, so what is being looked at does not jump.
  const main=list.closest('main'),view=main?.scrollTop>0?main.getBoundingClientRect():null,anchor=view&&[...list.children].find(node=>node.getBoundingClientRect().bottom>view.top+1),anchorKey=anchor?.dataset.groupKey,anchorTop=anchor?.getBoundingClientRect().top;
  list.replaceChildren(...[...groups].map(([key,jobs])=>{const card=jobs.length>1?downloadGroupCard(key,jobs.slice().sort((a,b)=>Number(Boolean(a.episodeLabel))-Number(Boolean(b.episodeLabel))||Number(a.episodeNumber)-Number(b.episodeNumber))):downloadCard(jobs[0]);card.dataset.groupKey=key;return card}));
  if(anchorKey){const again=[...list.children].find(node=>node.dataset.groupKey===anchorKey);if(again)main.scrollTop+=again.getBoundingClientRect().top-anchorTop}
  $('#emptyDownloads').classList.toggle('hidden',state.downloads.length>0);refreshEpisodeDownloadButtons()}
function renderLibrary(){$('#libraryCount').textContent=String(state.library.length);if(typeof catalogUpdateUI!=='undefined')catalogUpdateUI.renderLibrary();else renderCards('#libraryGrid',state.library);$('#emptyLibrary').classList.toggle('hidden',state.library.length>0);renderDownloads();}
function episodeDownloadJob(anime,episode){return state.downloads.find(job=>job.key===`${anime.mal_id||anime.id}:${episode.provider||'provider'}:${episode.url||episode.token||episode.id||episode.number}`)}
function episodeRef(episode){return encodeURIComponent(String(episode.url||episode.token||episode.id||episode.number||''))}
// Linkkf episodes saved before they carried a number (history, downloads) only have their name ("12", "12화").
function episodeNumberOf(episode){if(episode?.special)return null;return Number(episode?.number)||Number(String(episode?.name??'').match(/\d+/)?.[0])||null}
// How an episode is named: "12화", or a special's own label ("OVA 1화", "SP 노벨 히로인즈").
function episodeTitle(episode){const name=String(episode?.name||episode?.number||'');return /\d$/.test(name)?`${name}화`:name}
// A download's episode: its label when it is a special, else its number.
function jobEpisodeText(job){return job.episodeLabel||`${job.episodeNumber}화`}
function jobByRef(ref){return state.downloads.find(job=>episodeRef(job.episode||{})===ref)||(legacyEpisodeRefs.has(ref)?state.downloads.find(job=>episodeRef(job.episode||{})===legacyEpisodeRefs.get(ref)):undefined)}
// 애니24 moved from www.ohli24.net to ani.ohli24.com: an episode downloaded from the old site is the same series'
// episode of the same number (or special label) on the new one, so it shows as downloaded there.
const legacyEpisodeRefs=new Map();
function linkLegacyDownloads(anime,episodes){
  const key=value=>String(value||'').normalize('NFKC').replace(/\s+/g,'');
  const old=state.downloads.filter(job=>job.episode?.provider==='ohli24'&&/ohli24\.net\//i.test(job.episode.url||'')&&[job.title,job.anime?.title].some(title=>key(title)===key(anime.title)));
  for(const episode of episodes||[]){const job=old.find(item=>episode.special?item.episodeLabel===episodeTitle(episode):!item.episodeLabel&&Number(item.episodeNumber)===Number(episode.number));if(job)legacyEpisodeRefs.set(episodeRef(episode),episodeRef(job.episode))}
}
function downloadedSeries(reference){const identity=reference?.anime?.mal_id||reference?.anime?.id||reference?.title;return state.downloads.filter(job=>job.status==='completed'&&(job.anime?.mal_id||job.anime?.id||job.title)===identity).sort((a,b)=>a.episodeNumber-b.episodeNumber).map(job=>job.episode)}
function episodeDownloadMarkup(job){if(job?.status==='completed')return downloadIcon('delete');if(job&&['downloading','resolving','queued'].includes(job.status))return `<span class="download-ring" style="--progress:${job.progress||0}">${downloadIcon('close')}</span>`;if(job&&['paused','failed'].includes(job.status))return downloadIcon('retry');return downloadIcon('download')}
function refreshEpisodeDownloadButtons(){$$('.episode-download').forEach(button=>{const job=jobByRef(button.dataset.downloadRef);button.classList.toggle('active',Boolean(job));button.classList.toggle('completed',job?.status==='completed');button.classList.toggle('downloading',Boolean(job&&['downloading','resolving','queued'].includes(job.status)));button.innerHTML=episodeDownloadMarkup(job);button.title=job?.status==='completed'?'다운로드 삭제':job&&['downloading','resolving','queued'].includes(job.status)?'다운로드 취소':job&&['paused','failed'].includes(job.status)?'다운로드 다시 시작':'다운로드'})}
async function handleEpisodeDownload(anime,episode,resolveKind='provider'){const job=jobByRef(episodeRef(episode));if(job?.status==='completed'){await removeDownload(job);toast(`${jobEpisodeText(job)} 다운로드를 삭제했습니다.`);return}if(job&&['downloading','resolving','queued'].includes(job.status)){await window.lilac.cancelDownload(job.id);toast(`${jobEpisodeText(job)} 다운로드를 중지했습니다.`);return}if(job&&['paused','failed'].includes(job.status)){await window.lilac.resumeDownload(job.id);toast(`${jobEpisodeText(job)} 다운로드를 다시 시작합니다.`);return}await queueEpisodeDownload(anime,episode,resolveKind)}
async function queueEpisodeDownload(anime,episode,resolveKind='provider'){const number=Number(episode.number||String(episode.name).match(/\d+/)?.[0]||1),label=episode.special?episodeTitle(episode):'';const job=await window.lilac.addDownload({anime:normalize(anime),title:titleOf(anime),image:imageOf(anime),episode,episodeNumber:number,episodeLabel:label,resolveKind,subtitleSource:localStorage.getItem('subtitleSource')||'reanime',otherSiteTracks:otherSiteTracksOn(),opedAnalysis:localStorage.getItem('opedAudioAnalysis')!=='false'});toast(job.status==='completed'?`${label||`${number}화`}는 이미 저장되어 있습니다.`:`${label||`${number}화`}를 다운로드 대기열에 추가했습니다.`)}
// Loading more only appends cards, so cards already on screen do not replay their entrance animation.
// Sources whose list, detail and episodes come from the site's own pages or API (not Linkkf's).
const PROVIDER_SOURCES=['reanime','animenosub','miruro','ohli24','linkani'],SOURCE_LABELS={linkkf:'Linkkf',animenosub:'Animenosub',reanime:'RE:Anime',miruro:'Miruro',ohli24:'애니24',linkani:'링크애니'};
// 전체's sort: the orders each source can give (the first is its own; 인기순 is the site's for RE:Anime and Miruro, and
// Animenosub's 인기순 is its popular list), kept per source. Another than the source's own comes page by page from main
// (sortedCatalog). 애니24 lists have no year or score to sort by.
const ALL_SORTS={reanime:['popular','year','updated','score'],miruro:['popular','year','updated','score'],animenosub:['popular','year','updated','score'],linkkf:['default','year'],linkani:['default','popular','updated'],ohli24:['default','updated']},SORT_LABELS={popular:'인기순',default:'기본 순서',year:'최신순',updated:'최근 업데이트순',score:'평점순'};
const OWN_ORDER={reanime:'popular',miruro:'popular',linkkf:'default',linkani:'default',ohli24:'default'};
function allSort(){const available=ALL_SORTS[state.source]||[],supported=typeof catalogBrowser!=='undefined'&&catalogBrowser.active()?catalogBrowser.sortOptions():null,sorts=supported?available.filter(sort=>supported.includes(sort)):available;let picked='';try{picked=localStorage.getItem(`allSort:${state.source}`)||''}catch{}return sorts.includes(picked)?picked:sorts[0]||''}
const sortedMode=()=>{const sort=allSort();return Boolean(sort)&&sort!==OWN_ORDER[state.source]};
function sortedList(){const sort=allSort(),key=`${state.source}:${sort}`;if(state.sorted?.key!==key)state.sorted={key,sort,items:[],offset:0,done:false,loading:false,total:null,pending:false};return state.sorted}
function renderAllSort(){const box=$('#allSort'),available=ALL_SORTS[state.source]||[],filtered=typeof catalogBrowser!=='undefined'&&catalogBrowser.active(),sorts=filtered?available.filter(sort=>catalogBrowser.sortOptions()?.includes(sort)):available,picked=allSort();box.classList.toggle('hidden',sorts.length<2);box.replaceChildren(...sorts.map(sort=>{const button=document.createElement('button');button.type='button';button.setAttribute('role','radio');button.setAttribute('aria-checked',String(sort===picked));button.classList.toggle('selected',sort===picked);button.textContent=(filtered&&catalogBrowser.sortLabel?.(sort))||SORT_LABELS[sort];button.onclick=()=>{if(sort===allSort())return;try{localStorage.setItem(`allSort:${state.source}`,sort)}catch{}renderAllSort();$('#allGrid').replaceChildren();document.querySelector('main').scrollTo({top:0});loadFullCatalog()};return button}))}
function renderAll(){if(typeof catalogBrowser!=='undefined'&&catalogBrowser.active()){catalogBrowser.render();return}if(sortedMode()){const sorted=sortedList(),grid=$('#allGrid'),shown=[...grid.children].map(el=>el.dataset.id);if(shown.length&&shown.every((id,i)=>id===String(sorted.items[i]?.mal_id)))grid.append(...sorted.items.slice(shown.length).map(card));else renderCards('#allGrid',sorted.items);return}
  const items=[...new Map([...state.season,...state.top].map(a=>[a.mal_id,a])).values()],grid=$('#allGrid'),shown=[...grid.children].map(el=>el.dataset.id);if(shown.length&&!grid.classList.contains('loading-cards')&&shown.length<=items.length&&shown.every((id,i)=>id===String(items[i].mal_id))){if(items.length>shown.length)grid.append(...items.slice(shown.length).map(card))}else renderCards('#allGrid',items);$('#allStatus').textContent=`${items.length}개 작품 · ${SOURCE_LABELS[state.source]||'작품 정보'}`;}
async function loadSortedPage(){
  const sorted=sortedList(),label=SOURCE_LABELS[state.source],status=$('#allStatus');if(sorted.loading||sorted.done)return;sorted.loading=true;
  status.textContent=`${label} 목록을 ${SORT_LABELS[sorted.sort]}으로 불러오는 중...${sorted.items.length?` (${sorted.items.length}${sorted.total?` / ${sorted.total}`:''})`:''}`;
  try{
    const result=await window.lilac.providerCatalog(state.source,'',sorted.offset,sorted.sort);if(state.sorted!==sorted||(typeof catalogBrowser!=='undefined'&&catalogBrowser.active()))return;
    if(result.pending){sorted.done=true;sorted.pending=true;status.textContent=`${label} 전체 목록을 아직 받는 중이에요. 다 받으면 ${SORT_LABELS[sorted.sort]}으로 볼 수 있어요. 잠시 뒤 다시 열어 주세요.`;return}
    const before=sorted.items.length;sorted.items=[...new Map([...sorted.items,...result.data].map(a=>[a.mal_id,a])).values()];sorted.offset=result.nextOffset;sorted.total=result.total||null;sorted.done=Boolean(result.done)||!result.data.length||(sorted.items.length===before&&!result.nextOffset);
    renderAll();status.textContent=`${sorted.items.length}${sorted.total?` / ${sorted.total}`:''}개 작품 · ${SORT_LABELS[sorted.sort]}${sorted.done?'':' · 아래로 스크롤하면 더 불러옵니다.'}${result.note?` · ${result.note}`:''}`;
  }catch(e){if(state.sorted===sorted&&!(typeof catalogBrowser!=='undefined'&&catalogBrowser.active()))status.textContent=`목록을 불러오지 못했습니다: ${e.message}`}finally{sorted.loading=false}
}
async function loadFullCatalog(){if(typeof catalogBrowser!=='undefined'){catalogBrowser.initialize();if(catalogBrowser.active()){renderAllSort();await catalogBrowser.load();return}}renderAllSort();if(sortedMode()){const sorted=sortedList();if(sorted.loading)return;const offset=sorted.offset;renderAll();await loadSortedPage();const main=document.querySelector('main');if(state.sorted===sorted&&!sorted.done&&sorted.offset!==offset&&main.scrollHeight<=main.clientHeight+700)loadFullCatalog();return}renderAll();if(state.source==='linkkf'){loadLinkkfCatalogPage();return}if(!PROVIDER_SOURCES.includes(state.source)||state.catalogLoading||state.catalogDone||(state.catalogTotal!==null&&state.catalogOffset>=state.catalogTotal))return;state.catalogLoading=true;const label=SOURCE_LABELS[state.source];$('#allStatus').textContent=`${label} 목록을 더 불러오는 중... (${state.season.length}${state.catalogTotal?` / ${state.catalogTotal}`:''})`;try{const result=await window.lilac.providerCatalog(state.source,'',state.catalogOffset);if(typeof catalogBrowser!=='undefined'&&catalogBrowser.active())return;const before=state.season.length,merged=new Map([...state.season,...result.data].map(a=>[a.mal_id,a]));state.season=[...merged.values()];state.catalogOffset=state.source==='reanime'?state.catalogOffset+result.data.length:result.nextOffset;state.catalogTotal=result.total||null;state.catalogDone=Boolean(result.done)||result.data.length===0||state.season.length===before;renderAll();$('#allStatus').textContent=state.catalogTotal?`${state.season.length} / ${state.catalogTotal}개 작품 · 아래로 스크롤하면 더 불러옵니다.`:`${state.season.length}개 작품${state.catalogDone?'':' · 아래로 스크롤하면 더 불러옵니다.'}`}catch(e){if(!(typeof catalogBrowser!=='undefined'&&catalogBrowser.active()))$('#allStatus').textContent=`목록을 더 불러오지 못했습니다: ${e.message}`}finally{state.catalogLoading=false}}
async function loadLinkkfCatalogPage(){if(state.catalogLoading||state.catalogDone)return;state.catalogLoading=true;$('#allStatus').textContent=`Linkkf 목록을 더 불러오는 중... (${state.season.length})`;try{const page=state.catalogPage||2,result=await window.lilac.linkkfHome(page,20),before=state.season.length;if(typeof catalogBrowser!=='undefined'&&catalogBrowser.active())return;state.season=[...new Map([...state.season,...result.data].map(a=>[a.mal_id,a])).values()];state.catalogPage=page+1;state.catalogDone=result.data.length===0||state.season.length===before;renderAll();$('#allStatus').textContent=`${state.season.length}개 작품${state.catalogDone?'':' · 아래로 스크롤하면 더 불러옵니다.'}`}catch(e){if(!(typeof catalogBrowser!=='undefined'&&catalogBrowser.active()))$('#allStatus').textContent=`목록을 더 불러오지 못했습니다: ${e.message}`}finally{state.catalogLoading=false}}
function historyImage(h){if(h.image)return h.image;if(h.anime){const direct=imageOf(h.anime);if(direct)return direct}const title=h.subtitleTitle||h.name.split(' · ')[0];return imageOf([...state.season,...state.top,...state.library].find(a=>[titleOf(a),a.title,a.title_english].includes(title))||{})}
function renderHistory(){const list=$('#historyList');list.replaceChildren(...state.history.map(h=>{const row=document.createElement('article');row.className='history-card';row.tabIndex=0;row.setAttribute('role','button');const image=historyImage(h),episode=h.episode?.number||h.name.match(/(?:·|EP\.?)[^\d]*(\d+)/i)?.[1]||1;row.innerHTML=`<div class="history-thumb"${image?` style="background-image:url('${cssUrl(image)}')"`:''}><span class="history-card-play" aria-hidden="true"><svg viewBox="0 0 24 24"><path d="m9 6 9 6-9 6Z"/></svg></span><div class="history-progress"><i style="width:${Math.max(0,Math.min(100,h.progress||0))}%"></i></div></div><b ${h.anime?titleAttr(h.anime):''}>${escapeHtml(storedTitle(h))}</b><span>EP.${escapeHtml(String(episode))}</span>`;const key=historyKeyOf(h),activate=()=>{if(!historySelection.active){playHistoryItem(h);return}historySelection.keys.has(key)?historySelection.keys.delete(key):historySelection.keys.add(key);row.classList.toggle('selected',historySelection.keys.has(key));row.setAttribute('aria-pressed',String(historySelection.keys.has(key)));updateHistorySelectionBar()};row.classList.toggle('selecting',historySelection.active);if(historySelection.active){row.classList.toggle('selected',historySelection.keys.has(key));row.setAttribute('aria-pressed',String(historySelection.keys.has(key)));row.querySelector('.history-thumb').insertAdjacentHTML('beforeend','<span class="history-check" aria-hidden="true"><svg viewBox="0 0 24 24"><path d="m6 12 4 4 8-8"/></svg></span>')}row.onclick=activate;row.onkeydown=e=>{if(e.key==='Enter'||e.key===' '){e.preventDefault();activate()}};return row;}));updateHistorySelectionBar();$('#historyCount').textContent=`${state.history.length}개`;$('#emptyHistory').classList.toggle('hidden',state.history.length>0);list.classList.toggle('hidden',!state.history.length);}
// The work and its episodes for a history item: a finished download's own series, else the source's list (Linkkf: the
// server the episode came from).
async function historySeries(item){let anime=item.anime||[...state.season,...state.top,...state.library].find(a=>[titleOf(a),a.title,a.title_english,displayTitles.get(animeTitleKey(a))?.ko,displayTitles.get(animeTitleKey(a))?.en].includes(item.subtitleTitle||item.name.split(' · ')[0])),episodes=[],localJob=item.episode?jobByRef(episodeRef(item.episode)):null;if(localJob?.status==='completed'){anime=localJob.anime||anime;episodes=downloadedSeries(localJob)}else try{if(anime?.provider==='linkkf'){const servers=await window.lilac.linkkfEpisodes(anime.id);episodes=servers.find(server=>server.episodes.some(ep=>ep.token===item.episode?.token))?.episodes||servers[0]?.episodes||[]}else if(anime&&PROVIDER_SOURCES.includes(anime.provider)){const detail=await window.lilac.providerDetail(anime);anime=detail.data;episodes=detail.episodes||[]}}catch{}if(!episodes.length&&item.episode?.provider==='reanime'&&URL.canParse?.(item.episode.url)){const current=Number(item.episode.number)||1,parsed=new URL(item.episode.url),next={...item.episode,name:String(current+1),number:current+1,url:`${parsed.origin}/watch/${parsed.pathname.split('/').filter(Boolean).pop()}?ep=${current+1}`};episodes=[item.episode,next]}return {anime,episodes}}
// An entry from the Android app whose episode address it could not tell (Animenosub, 애니24, 링크애니; see device-sync.js)
// plays the episode of that number from the work's list, and that episode's entry takes its place. One whose address it
// could tell (Re:Anime, Miruro) also plays the work's own listed episode: the phone's carries no AniList id and none of
// the list's other fields.
async function playHistoryItem(item){const {anime,episodes}=await historySeries(item),listed=item.episode&&(item.androidEpisodeKey||!item.episode.url&&!item.episode.token)?episodes[episodeIndex(episodes,item.episode)]:null,episode=listed||item.episode,name=listed&&anime?.title?`${titleOf(anime)} · ${episodeTitle(listed)}`:item.name;if(episode&&!episode.url&&!episode.token&&!episode.id){toast(`${episodeTitle(episode)}를 이 작품의 회차 목록에서 찾지 못했어요.`);return}
// As on Android, continue watching reopens the last played episode; from 95% on it starts over (see play()).
const context={episode,subtitleTitle:item.subtitleTitle||(anime?.title?titleOf(anime):''),image:item.image,resumeProgress:item.progress,replacesHistory:listed?historyKeyOf(item):null,comparisonEpisodes:nearbyEpisodes(episodes,episode),seriesEpisodes:episodes,resolveKind:item.resolveKind||(anime?.provider==='linkkf'?'linkkf':undefined),anime};if(item.episode){await resolveIntoPlayer(()=>context.resolveKind==='linkkf'?window.lilac.linkkfResolve(episode):window.lilac.providerResolve(episode),name,context,item.subtitleTitle||item.name.split(' · ')[0],episodeNumberOf(episode)||1)}else play(item.src,item.name,context)}

// Android DetailScreen parity: episodes are paged (Re:Anime 100, others 50), can be listed
// newest first, and Re:Anime rows carry filler/recap/aired/playable metadata (v0.3.9). Every source uses the same rows.
// 본 회차 (애니24처럼): an episode played to 90% or more is checked as watched (and stays so: history's `watched`); one
// started shows how far, with a bar.
const WATCHED_PERCENT=90;
function episodeWatchMark(percent){return percent==null?'':percent>=WATCHED_PERCENT?'<i class="episode-badge watched"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="m6 12 4 4 8-8"/></svg>시청함</i>':percent>0?`<i class="episode-badge watching">${percent}% 시청</i>`:''}
function episodeRichRow(ep,index,progress=null){const unavailable=ep.playable===false,title=ep.title&&ep.title!==`Episode ${ep.number}`?ep.title:episodeTitle(ep),percent=progress==null?null:Math.max(0,Math.min(100,Math.round(Number(progress)||0))),watched=percent!=null&&percent>=WATCHED_PERCENT;return `<div class="episode-row rich${unavailable?' unavailable':''}${watched?' watched':percent?' watching':''}"><button class="episode-btn" data-index="${index}" ${unavailable?'disabled':''}><span class="episode-number">${escapeHtml(ep.name)}</span><span class="episode-copy"><b>${escapeHtml(title)}</b>${ep.nativeTitle?`<small>${escapeHtml(ep.nativeTitle)}</small>`:''}<span class="episode-meta">${ep.dub?'<i class="episode-badge dub">더빙</i>':''}${ep.isFiller?'<i class="episode-badge filler">FILLER</i>':''}${ep.isRecap?'<i class="episode-badge recap">RECAP</i>':''}${episodeWatchMark(percent)}${ep.airedDate?`<time>${escapeHtml(ep.airedDate.split('T')[0])}</time>`:''}${unavailable?'<em>재생 불가</em>':''}</span></span></button><button class="episode-download" data-download-index="${index}" data-download-ref="${episodeRef(ep)}" title="다운로드" ${unavailable?'disabled':''}>${episodeDownloadMarkup(jobByRef(episodeRef(ep)))}</button>${percent&&!watched?`<span class="episode-watch-bar" aria-hidden="true"><i style="width:${percent}%"></i></span>`:''}</div>`}
// How far each listed episode was watched (index -> progress %), from the watch history: the same episode, or for an
// entry of this work (another source's, the phone's) the episode of the same number, as 이어보기 matches it.
function episodeWatchProgress(anime,episodes){
  const refs=new Map(episodes.map((ep,index)=>[episodeRef(ep),index])),numberOf=ep=>Number(ep?.number??String(ep?.name??'').match(/\d+/)?.[0]),progress=new Map();
  for(const item of state.history){if(!item.episode)continue;let index=refs.get(episodeRef(item.episode));
    if(index==null&&item.anime&&anime&&String(item.anime.mal_id)===String(anime.mal_id)){const number=numberOf(item.episode);if(Number.isFinite(number))index=episodes.findIndex(ep=>numberOf(ep)===number&&!ep.dub===!item.episode.dub)}
    // Once watched it stays checked, though watching it again starts its progress over.
    if(index==null||index<0)continue;const value=item.watched?100:Number(item.progress)||0;if(!progress.has(index)||value>progress.get(index))progress.set(index,value)}
  return progress;
}
function mountEpisodeList(container,{heading,episodes,anime,resolveKind='provider',onPlay}){
  const sortKey=`episodeNewestFirst:${anime.mal_id||anime.id}`,pageSize=anime.provider==='reanime'?100:50,section=document.createElement('div');let page=0,newestFirst=localStorage.getItem(sortKey)==='true';
  section.className='episode-section';container.append(section);
  const render=()=>{
    const ordered=newestFirst?episodes.slice().reverse():episodes,pages=Math.max(1,Math.ceil(ordered.length/pageSize));page=Math.min(page,pages-1);
    const label=ep=>escapeHtml(String(ep?.name??ep?.number??''));
    const pager=pages>1?`<div class="episode-pager">${Array.from({length:pages},(_,i)=>`<button type="button" data-page="${i}" class="${i===page?'selected':''}">${label(ordered[i*pageSize])}–${label(ordered[Math.min(ordered.length,(i+1)*pageSize)-1])}</button>`).join('')}</div>`:'';
    const watched=episodeWatchProgress(anime,episodes),rows=ordered.slice(page*pageSize,(page+1)*pageSize).map(ep=>{const index=episodes.indexOf(ep);return episodeRichRow(ep,index,watched.get(index)??null)}).join('');
    section.innerHTML=`<div class="episode-block-head"><h3>${escapeHtml(heading)} <small>${episodes.length}화</small></h3><div class="episode-tools"><button type="button" class="episode-sort">${newestFirst?'최신화순':'오래된화순'}</button><button type="button" class="batch-download">${downloadIcon('offline')}<span>전체 저장</span></button></div></div>${pager}<div class="episode-list rich">${rows}</div>`;
    section.querySelector('.episode-sort').onclick=()=>{newestFirst=!newestFirst;localStorage.setItem(sortKey,String(newestFirst));page=0;render()};
    section.querySelectorAll('[data-page]').forEach(button=>button.onclick=()=>{page=Number(button.dataset.page);render()});
    section.querySelectorAll('.episode-btn').forEach(button=>button.onclick=()=>{const ep=episodes[Number(button.dataset.index)];if(ep.playable===false){toast('Re:Anime에서 재생할 수 없는 회차입니다.');return}onPlay(ep)});
    // A download that cannot be queued (no download folder: an external drive unplugged) says why, rather than nothing.
    section.querySelectorAll('[data-download-index]').forEach(button=>button.onclick=()=>handleEpisodeDownload(anime,episodes[Number(button.dataset.downloadIndex)],resolveKind).catch(error=>toast(`다운로드하지 못했습니다: ${ipcMessage(error)}`)));
    section.querySelector('.batch-download').onclick=async()=>{const targets=episodes.filter(ep=>ep.playable!==false&&!jobByRef(episodeRef(ep)));let added=0;try{for(const ep of targets){await queueEpisodeDownload(anime,ep,resolveKind);added++}toast(`${targets.length}개 회차를 순서대로 저장합니다.`)}catch(error){toast(`${added?`${added}개 회차를 추가한 뒤 멈췄습니다. `:''}다운로드하지 못했습니다: ${ipcMessage(error)}`)}};
    refreshEpisodeDownloadButtons();
  };
  section.refreshWatched=render;render();
}
function relationLabel(value=''){return String(value).replace(/_/g,' ').toLowerCase().replace(/^./,c=>c.toUpperCase())}
function renderRelated(groups){
  const block=$('#relatedBlock'),tabs=$('#detailContent .detail-tabs');if(!block||!groups.length)return;
  block.replaceChildren(...groups.map(group=>{const el=document.createElement('div');el.className='related-group';el.innerHTML=`<h3>${escapeHtml(group.name)}${group.count?` <small>${group.count}</small>`:''}</h3><div class="poster-rail"></div>`;el.querySelector('.poster-rail').replaceChildren(...group.items.map(card));return el}));
  tabs.classList.remove('hidden');tabs.querySelector('[data-detail-tab="related"]')?.classList.remove('hidden');
}
// --- 작품 정보 더 보기: what AniList and MAL know of the work (main: anime:extras), filled in when it comes ---
// The next episode's air time under the work's facts, a PV button, AniList's related works for the sources that list
// none and the works recommended with it (관련 작품 tab), and a 캐릭터·정보 tab: main characters with their Japanese
// voices, opening and ending songs (MAL), tags and official sites.
const RELATION_NAMES={PREQUEL:'전편',SEQUEL:'후속편',PARENT:'본편',SIDE_STORY:'외전',SPIN_OFF:'스핀오프',ALTERNATIVE:'다른 버전',SUMMARY:'총집편',COMPILATION:'총집편',CONTAINS:'포함 작품',CHARACTER:'같은 캐릭터',OTHER:'기타'};
// An AniList entry is not a work of the source playing: its card searches the source for it (by its Korean name on the
// Korean sites, when that is known).
function searchSourceFor(a){
  const known=displayTitles.get(animeTitleKey(a))||{},query=(['ohli24','linkani','linkkf'].includes(state.source)&&known.ko)||a.title||a.title_japanese||'';
  if(!query)return;$('#detailDialog').close();doSearch(query);
}
function extraCard(entry,label=''){
  const a={provider:'anilist',id:entry.anilistId,mal_id:`anilist:${entry.anilistId}`,title:entry.title,title_english:entry.title,title_japanese:entry.title_japanese,anilistId:entry.anilistId,malId:entry.malId};
  const el=document.createElement('article');el.className='anime-card extra-card';el.tabIndex=0;el.setAttribute('role','button');el.title='현재 콘텐츠 소스에서 이 작품 검색';
  el.innerHTML=`<div class="poster">${entry.score?`<span class="score">★ ${escapeHtml(String(entry.score))}</span>`:''}</div><h3 ${titleAttr(a)}>${escapeHtml(titleOf(a))}</h3><p>${escapeHtml([entry.year,String(entry.type||'').replace(/_/g,' '),label].filter(Boolean).join(' · '))}</p>`;
  setBackgroundImage(el.querySelector('.poster'),entry.image);
  el.addEventListener('click',()=>searchSourceFor(a));
  el.addEventListener('keydown',e=>{if(e.key==='Enter'||e.key===' '){e.preventDefault();searchSourceFor(a)}});
  return el;
}
function airingText(next,now=Date.now()){
  const at=new Date(next.at),left=next.at-now;if(!Number.isFinite(at.getTime())||left<-60000)return '';
  const when=at.toLocaleString('ko-KR',{month:'long',day:'numeric',weekday:'short',hour:'2-digit',minute:'2-digit'});
  const hours=Math.floor(left/3600000),soon=left<3600000?'곧':hours<24?`${hours}시간 후`:`${Math.floor(hours/24)}일 후`;
  return `다음 화 · ${next.episode}화 일본 방영 ${when} (${soon})`;
}
function mountDetailExtras(a,token){
  if(typeof window.lilac.animeExtras!=='function')return;
  window.lilac.animeExtras(normalize(a)).then(extras=>{
    const tabs=$('#detailContent .detail-tabs'),info=$('#infoBlock'),related=$('#extraRelatedBlock');
    if(!extras||openDetail.token!==token||!tabs||!info||!related)return;
    const airing=extras.nextAiring?airingText(extras.nextAiring):'',line=$('#detailContent .detail-airing');
    if(airing&&line){line.textContent=airing;line.classList.remove('hidden')}
    if(extras.trailer&&!$('#detailContent .detail-trailer')){
      const button=document.createElement('button');button.type='button';button.className='ghost detail-trailer';button.innerHTML='<svg class="external-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M8 5v14l11-7z"/></svg><span>PV</span>';
      button.onclick=()=>window.lilac.openExternal(extras.trailer);$('#detailContent .detail-actions')?.append(button);
    }
    // 관련 작품: AniList's relations where the source lists none of its own, then the recommended works.
    const groups=[];
    if(!['reanime','miruro','linkkf'].includes(a.provider)){
      const byKind=new Map();for(const item of extras.relations||[]){const name=RELATION_NAMES[item.relationType]||'관련 작품';if(!byKind.has(name))byKind.set(name,[]);byKind.get(name).push(item)}
      for(const [name,items] of byKind)groups.push({name,items});
    }
    if(extras.recommendations?.length)groups.push({name:'비슷한 작품',items:extras.recommendations});
    related.replaceChildren(...groups.map(group=>{const el=document.createElement('div');el.className='related-group';el.innerHTML=`<h3>${escapeHtml(group.name)} <small>AniList · 누르면 현재 소스에서 검색</small></h3><div class="poster-rail"></div>`;el.querySelector('.poster-rail').replaceChildren(...group.items.map(item=>extraCard(item)));return el}));
    // 캐릭터·정보
    const parts=[];
    if(extras.characters?.length)parts.push(`<h3>캐릭터 · 성우</h3><div class="cast-grid">${extras.characters.map((item,index)=>`<div class="cast-item"><span class="cast-face" data-cast="${index}"></span><div><b>${escapeHtml(item.native||item.name)}</b><small>${escapeHtml([item.native?item.name:'',item.role==='MAIN'?'주연':item.role==='SUPPORTING'?'조연':''].filter(Boolean).join(' · '))}</small>${item.voice||item.voiceNative?`<small>CV ${escapeHtml(item.voiceNative||item.voice)}</small>`:''}</div></div>`).join('')}</div>`);
    const songs=(title,list)=>list?.length?`<h3>${title}</h3><ul class="theme-list">${list.map(text=>`<li>${escapeHtml(text)}</li>`).join('')}</ul>`:'';
    parts.push(songs('오프닝 곡',extras.themes?.openings),songs('엔딩 곡',extras.themes?.endings));
    if(extras.tags?.length)parts.push(`<h3>태그</h3><div class="tags">${extras.tags.map(tag=>`<span>${escapeHtml(tag)}</span>`).join('')}</div>`);
    const links=[...(extras.url?[{site:'AniList',url:extras.url}]:[]),...(extras.malId?[{site:'MyAnimeList',url:`https://myanimelist.net/anime/${Number(extras.malId)}`}]:[]),...(extras.links||[])];
    if(links.length)parts.push(`<h3>공식 · 정보 사이트</h3><div class="link-list">${links.map((link,index)=>`<button type="button" class="ghost" data-link="${index}">${escapeHtml(link.site)}</button>`).join('')}</div>`);
    info.innerHTML=parts.filter(Boolean).join('');
    info.querySelectorAll('[data-cast]').forEach(el=>setBackgroundImage(el,extras.characters[Number(el.dataset.cast)]?.image));
    info.querySelectorAll('[data-link]').forEach(button=>button.onclick=()=>window.lilac.openExternal(links[Number(button.dataset.link)].url));
    const hasInfo=Boolean(info.children.length),hasRelated=Boolean(related.children.length||$('#relatedBlock')?.children.length);
    if(!hasInfo&&!hasRelated)return;
    tabs.classList.remove('hidden');
    tabs.querySelector('[data-detail-tab="info"]')?.classList.toggle('hidden',!hasInfo);
    tabs.querySelector('[data-detail-tab="related"]')?.classList.toggle('hidden',!hasRelated);
  }).catch(()=>{});
}
function selectDetailTab(name){$$('#detailContent [data-detail-tab]').forEach(button=>{const selected=button.dataset.detailTab===name;button.classList.toggle('selected',selected);button.setAttribute('aria-selected',String(selected))});$('#episodeBlock')?.classList.toggle('hidden',name!=='episodes');$('#relatedBlock')?.classList.toggle('hidden',name!=='related');$('#extraRelatedBlock')?.classList.toggle('hidden',name!=='related');$('#infoBlock')?.classList.toggle('hidden',name!=='info')}

// Detail "재생" (Android DetailScreen): the most recently played episode of this anime,
// otherwise the first playable one.
function resumeEpisode(anime,episodes){
  const playable=episodes.filter(ep=>ep.playable!==false),refs=new Set(episodes.map(episodeRef));
  const last=state.history.find(item=>item.episode&&(refs.has(episodeRef(item.episode))||(item.anime&&String(item.anime.mal_id)===String(anime.mal_id))));
  if(!last)return {episode:playable[0]||null,resume:false};
  const numberOf=ep=>Number(ep.number??String(ep.name).match(/\d+/)?.[0]);
  const index=episodes.findIndex(ep=>episodeRef(ep)===episodeRef(last.episode)||(Number.isFinite(numberOf(last.episode))&&numberOf(ep)===numberOf(last.episode)&&!ep.dub===!last.episode.dub));
  if(index<0)return {episode:playable[0]||null,resume:false};
  // Android: the last played episode; it resumes below 95% and starts over from there on.
  return {episode:episodes[index],resume:Number(last.progress)>0&&Number(last.progress)<95};
}

function linkkfResumeTarget(anime,servers){
  const refs=new Set(state.history.filter(item=>item.episode).map(item=>episodeRef(item.episode)));
  const server=servers.find(item=>item.episodes.some(ep=>refs.has(episodeRef(ep))))||servers[0];
  return {...resumeEpisode(anime,server?.episodes||[]),episodes:server?.episodes||[]};
}

// A story the source gives in English (Re:Anime, Miruro, Animenosub) in Korean from TMDB, when a TMDB key is set and it
// has one ('' otherwise, and the source's text stays).
const koreanOverview=a=>/[가-힣]/.test(a?.synopsis||'')||!a?(Promise.resolve('')):window.lilac.animeOverview({provider:a.provider||'',id:a.id??null,mal_id:a.mal_id??null,title:a.title||'',title_english:a.title_english||'',title_japanese:a.title_japanese||'',romaji:a.romaji||''}).catch(()=>'');
// Home spotlight: up to five shows. The large poster is the one described; a smaller one switches to it, and the
// bar under the large one moves on to the next when it fills (it waits while the pointer or focus is on the hero).
let heroPicks=[],heroLabels=[],heroIndex=0;
// 추천: five works a day, a new set each day (the same all day), taken in turn from this season, what is on air and the
// popular list, each with its own label. Works in 시청기록 are left out (이어서 보기 has them). The first five of this
// season alone were the same for the whole season.
function heroSelection(){
  const day=Math.floor((Date.now()-new Date().getTimezoneOffset()*60000)/86400000);
  const watched=new Set(state.history.flatMap(item=>[item.anime?.mal_id!=null?`id:${item.anime.mal_id}`:'',item.subtitleTitle?`title:${item.subtitleTitle}`:'']).filter(Boolean));
  const fresh=a=>!watched.has(`id:${a.mal_id}`)&&!watched.has(`title:${titleOf(a)}`);
  // A shuffle of the list's first 40 (the better known ones), seeded by the day and the list.
  const shuffled=(list,seed)=>{let s=seed>>>0;const rand=()=>{s=s+0x6D2B79F5>>>0;let t=Math.imul(s^s>>>15,1|s);t=t+Math.imul(t^t>>>7,61|t)^t;return((t^t>>>14)>>>0)/4294967296};const out=list.slice(0,40);for(let i=out.length-1;i>0;i--){const j=Math.floor(rand()*(i+1));[out[i],out[j]]=[out[j],out[i]]}return out};
  const pools=[[state.current?.length?state.current:state.season,'이번 시즌 신작'],[state.airing,'지금 방영 중'],[state.top,'인기 작품']]
    .map(([list,label],index)=>{const art=(list||[]).filter(a=>imageOf(a));return {label,items:shuffled(art.filter(fresh).length>=3?art.filter(fresh):art,day*7+index)}}).filter(pool=>pool.items.length);
  const picks=[],seen=new Set();
  for(let round=0;picks.length<5&&pools.some(pool=>pool.items.length>round);round++)for(const pool of pools){const a=pool.items[round];if(a&&picks.length<5&&!seen.has(String(a.mal_id))){seen.add(String(a.mal_id));picks.push([a,pool.label])}}
  return picks;
}
function renderHero(picks){const hero=$('#hero');heroPicks=picks.map(([a])=>a);heroLabels=picks.map(([,label])=>label);heroPicks.forEach(readyArtwork);hero.classList.remove('skeleton');hero.querySelector('.hero-picks').replaceChildren(...heroPicks.map((a,i)=>{const pick=document.createElement('button');pick.type='button';pick.className='hero-pick';pick.setAttribute('aria-label',titleOf(a));pick.innerHTML='<span class="hero-pick-art"></span><span class="hero-pick-progress"><i></i></span>';setBackgroundImage(pick.querySelector('.hero-pick-art'),imageOf(a));pick.onclick=()=>i===heroIndex?openDetail(a.mal_id):showHero(i);pick.querySelector('.hero-pick-progress i').addEventListener('animationend',()=>{if(heroPicks.length>1&&!matchMedia('(prefers-reduced-motion: reduce)').matches)showHero((heroIndex+1)%heroPicks.length)});return pick}));showHero(0)}
function showHero(index){const a=heroPicks[index];if(!a)return;heroIndex=index;const hero=$('#hero'),libraryButton=hero.querySelector('.library-toggle');hero.querySelector('.hero-label').textContent=heroLabels[index]||'';setBackgroundImage(hero.querySelector('.hero-backdrop'),imageOf(a));hero.querySelector('.hero-count').textContent=heroPicks.length>1?`${String(index+1).padStart(2,'0')} / ${String(heroPicks.length).padStart(2,'0')}`:'';$$('#hero .hero-pick').forEach((pick,i)=>{pick.classList.toggle('active',i===index);pick.setAttribute('aria-current',String(i===index))});const copy=hero.querySelector('.hero-copy');copy.classList.remove('swap');void copy.offsetWidth;copy.classList.add('swap');hero.querySelector('h1').textContent=titleOf(a);titleAnime.set(animeTitleKey(a),a);hero.querySelector('h1').dataset.titleFor=animeTitleKey(a);hero.querySelector('.hero-meta').innerHTML=[a.score?`<span class="hero-score">★ ${escapeHtml(String(a.score))}</span>`:'',a.year?`<span>${escapeHtml(String(a.year))}</span>`:'',a.type?`<span class="hero-badge">${escapeHtml(a.type)}</span>`:'',LilacAnimeMeta.episodeLabel(a)?`<span>${escapeHtml(LilacAnimeMeta.episodeLabel(a))}</span>`:''].join('');const heroCopy=hero.querySelector('p'),heroKey=animeTitleKey(a),showHeroCopy=text=>{text=cleanSynopsis(text);if(!text||hero.querySelector('h1').dataset.titleFor!==heroKey)return false;heroCopy.textContent=text;return true};let heroKorean=/[가-힣]/.test(a.synopsis||'');heroCopy.textContent='';showHeroCopy(a.synopsis);koreanOverview(a).then(text=>{if(showHeroCopy(text))heroKorean=true});if(!a.synopsis)heroDetail(a).then(detail=>{if(!heroKorean)showHeroCopy(detail?.synopsis)}).catch(()=>{});hero.querySelector('.primary').onclick=()=>openDetail(a.mal_id);updateLibraryButton(libraryButton,saved(a.mal_id));libraryButton.onclick=e=>toggleLibrary(a,e.currentTarget);showHeroArtwork(hero,a,heroKey);}
// The spotlight's artwork: its wide picture, sharp, in place of the blurred poster (.has-banner), and its Korean title
// logo, with the text title kept small under it (it says the season). Asked ahead in renderHero, so a pick switched to
// shows them at once; without a banner the blurred poster stays.
function showHeroArtwork(hero,a,key){
  const title=hero.querySelector('h1'),logo=hero.querySelector('.hero-logo')||Object.assign(document.createElement('img'),{className:'hero-logo',alt:''});
  if(!logo.isConnected)title.before(logo);logo.hidden=true;title.classList.remove('under-logo');hero.classList.remove('has-banner');
  readyArtwork(a).then(art=>{
    if(title.dataset.titleFor!==key)return;
    if(art.banner){const backdrop=hero.querySelector('.hero-backdrop');backdrop.dataset.backgroundFor=art.banner;backdrop.style.backgroundImage=`url(${JSON.stringify(art.banner)})`;hero.classList.add('has-banner')}
    if(art.logo){logo.src=art.logo.url;logo.classList.toggle('contrast',art.logo.contrast);logo.hidden=false;title.classList.add('under-logo')}
  });
}
// Catalogue rows carry no synopsis; the hero asks the same source the detail page uses, and shows it in whatever
// language it comes in until a Korean overview turns up.
function heroDetail(a){const id=String(a.mal_id);if(id.startsWith('linkkf:'))return window.lilac.linkkfDetail(id.slice(7)).then(r=>r?.data);if(/^(animenosub|reanime|miruro|ohli24|linkani):/.test(id))return window.lilac.providerDetail(a).then(r=>r?.data);return window.lilac.detail(id).then(r=>r?.data)}
function cleanSynopsis(text){return String(text||'').replace(/<[^>]*>/g,' ').replace(/\s*[(\[](?:Source|출처)[^)\]]*[)\]]\s*$/i,'').replace(/\s+/g,' ').trim()}
// A work's artwork, loaded: the wide header picture (TMDB backdrop or AniList banner) and its Korean title logo, each
// '' / null when there is none or it does not load. Of the logos, the one that stands out on the theme: the lightest
// on the dark page, the darkest on the light one; one that still blends in gets an outline (contrast). Asked once per
// work: the detail page and the home spotlight share it, and the spotlight's picks are asked ahead.
const artworkReady=new Map();
function loadedImage(url){return url?displayImage(url).then(src=>new Promise(resolve=>{const image=new Image();image.onload=()=>resolve(src);image.onerror=()=>resolve('');image.src=src})):Promise.resolve('')}
function readyArtwork(a){
  const key=`${a.provider||'jikan'}:${a.id??a.mal_id}:${document.body.classList.contains('light')?'light':'dark'}${a.title_japanese?':ja':''}${a.anilistId?':al':''}`;
  if(!artworkReady.has(key))artworkReady.set(key,window.lilac.animeArtwork({provider:a.provider||'',id:a.id??null,mal_id:a.mal_id??null,title:a.title||'',title_english:a.title_english||'',title_japanese:a.title_japanese||'',romaji:a.romaji||'',type:a.type||'',anilistId:a.anilistId||null,malId:a.malId||null}).then(async({banner,logos=[]}={})=>{
    const light=document.body.classList.contains('light'),logo=logos.slice().sort((x,y)=>light?x.light-y.light:y.light-x.light)[0];
    const [bannerUrl,logoUrl]=await Promise.all([loadedImage(banner),loadedImage(logo?.url)]);
    return {banner:bannerUrl,logo:logoUrl?{url:logoUrl,contrast:light?logo.light>.7:logo.light<.35}:null};
  }).catch(()=>({banner:'',logo:null})));
  return artworkReady.get(key);
}
const within=(promise,ms,fallback)=>Promise.race([promise,new Promise(resolve=>setTimeout(()=>resolve(fallback),ms))]);
const logoMarkup=logo=>`<img class="detail-logo${logo.contrast?' contrast':''}" src="${escapeHtml(logo.url)}" alt="">`;
// On the detail page, the header picture and the logo, with the text title kept small under the logo: the logo is
// the series', so the title tells which season it is.
function applyDetailArtwork(art,token){
  if(!art||openDetail.token!==token)return;
  const hero=$('#detailContent .detail-hero'),title=$('#detailContent .detail-info h1');
  if(art.banner&&hero){hero.style.backgroundImage=`url(${JSON.stringify(art.banner)})`;hero.classList.add('banner')}
  if(art.logo&&title&&!title.previousElementSibling?.classList.contains('detail-logo')){title.insertAdjacentHTML('beforebegin',logoMarkup(art.logo));title.classList.add('under-logo')}
}
async function openDetail(id) {
  const dialog=$('#detailDialog'),token=Symbol(id);openDetail.token=token;openDetail.refresh=null;$('#detailContent').innerHTML='<div class="empty-state"><p>작품 정보를 불러오는 중...</p></div>';if(!dialog.open)dialog.showModal();$('#detailContent').scrollTop=0;
  try {
    const isLinkkf=String(id).startsWith('linkkf:'); const isExternal=/^(animenosub|reanime|miruro|ohli24|linkani):/.test(String(id));
    const known=animeById(id);if(isExternal&&!known)throw new Error('작품 정보를 찾지 못했습니다. 목록에서 다시 선택해 주세요.');
    // The artwork is asked for alongside the work's details (from its card when there is one); when the card's titles
    // do not find both pictures, the details' (with the original title) are tried too.
    const earlyArt=known?readyArtwork(known):null;
    const providerResult=isExternal?await window.lilac.providerDetail(known):null;if(providerResult?.data?.provider==='ohli24')linkLegacyDownloads(providerResult.data,providerResult.episodes);
    const {data:a}=isLinkkf?await window.lilac.linkkfDetail(String(id).slice(7)):isExternal?providerResult:await window.lilac.detail(id);if(openDetail.token!==token)return;
    // The page appears as soon as the work is loaded: header picture, logo and Korean story already at hand (cached)
    // are drawn with it, the others filled in when they come (each on its own, so one slow lookup holds back nothing).
    const artReady=earlyArt?earlyArt.then(found=>found.banner&&found.logo?found:readyArtwork(a)):readyArtwork(a),overviewReady=koreanOverview(a);
    const [art,overview]=await Promise.all([within(artReady,0,null),within(overviewReady,0,null)]);if(openDetail.token!==token)return;const isSaved=saved(a.mal_id),isReAnime=a.provider==='reanime';
    const native=a.title_japanese&&a.title_japanese!==titleOf(a)?a.title_japanese:'';
    const meta=[a.type,a.year,a.status,a.aired,(a.studios||[]).slice(0,2).map(x=>x.name).join(', ')].filter(Boolean).map(x=>escapeHtml(String(x))).join(' · ');
    $('#detailContent').innerHTML=`<div class="detail-hero"></div><div class="detail-body"><img alt=""><div class="detail-info"><span class="eyebrow">${escapeHtml(a.type||'ANIME')} · ${a.score?`★ ${escapeHtml(String(a.score))}`:isLinkkf?'LINKKF':'평점 없음'}</span>${art?.logo?logoMarkup(art.logo):''}<h1 ${art?.logo?'class="under-logo" ':''}${titleAttr(a)}>${escapeHtml(titleOf(a))}</h1>${native?`<p class="detail-native">${escapeHtml(native)}</p>`:''}${meta?`<p class="detail-meta">${meta}</p>`:''}<p class="detail-stats hidden"></p><p class="detail-airing hidden"></p><div class="tags">${(a.genres||[]).slice(0,5).map(g=>`<span>${escapeHtml(g.name)}</span>`).join('')}</div><p class="detail-synopsis"${overview?' title="줄거리: TMDB"':''}>${escapeHtml(overview||a.synopsis||'등록된 줄거리가 없습니다.')}</p><div class="detail-actions"><button class="primary detail-play" ${providerResult?.unavailable?'disabled':''}>${providerResult?.unavailable?'현재 재생 불가':isLinkkf?'회차 불러오기':playLabel('플레이어 열기')}</button><button class="ghost detail-save library-toggle ${isSaved?'saved':''}">${heartIcon()}<span>내 목록</span></button>${a.url?'<button class="ghost detail-web"><svg class="external-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M14 4h6v6M20 4l-9 9M18 14v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h5"/></svg><span>작품 정보</span></button>':''}</div><div class="detail-tabs hidden" role="tablist"><button type="button" role="tab" data-detail-tab="episodes" class="selected" aria-selected="true">회차</button><button type="button" role="tab" data-detail-tab="related" aria-selected="false">관련 작품</button><button type="button" role="tab" data-detail-tab="info" class="hidden" aria-selected="false">캐릭터·정보</button></div><div id="episodeBlock" class="episode-block">${providerResult?.unavailable?'<p class="episode-loading">현재 제공처에 영상이 없는 작품입니다. 설정에서 다른 콘텐츠 소스를 선택해 주세요.</p>':''}</div><div id="relatedBlock" class="related-block hidden"></div><div id="extraRelatedBlock" class="related-block hidden"></div><div id="infoBlock" class="info-block hidden"></div></div></div>`;
    if(art?.banner)applyDetailArtwork({banner:art.banner,logo:null},token);else setBackgroundImage($('#detailContent .detail-hero'),imageOf(a));if(!art)artReady.then(ready=>applyDetailArtwork(ready,token));if(overview==null)overviewReady.then(text=>{const p=$('#detailContent .detail-synopsis');if(text&&p&&openDetail.token===token){p.textContent=text;p.title='줄거리: TMDB'}});setImageSource($('#detailContent .detail-body img'),imageOf(a));
    $$('#detailContent [data-detail-tab]').forEach(button=>button.onclick=()=>selectDetailTab(button.dataset.detailTab));
    const playProvider=ep=>{closeDetailForPlayer();return resolveIntoPlayer(()=>window.lilac.providerResolve(ep),`${titleOf(a)} · ${episodeTitle(ep)}`,{episode:ep,subtitleTitle:titleOf(a),image:imageOf(a),comparisonEpisodes:nearbyEpisodes(providerResult.episodes,ep),seriesEpisodes:providerResult.episodes,anime:normalize(a)},titleOf(a),ep.number||1)};
    if(isExternal&&providerResult.episodes?.length&&!providerResult.unavailable){openDetail.refresh=()=>{const target=resumeEpisode(a,providerResult.episodes);if(target.episode)$('.detail-play').innerHTML=playLabel(`${episodeTitle(target.episode)} ${target.resume?'이어보기':'재생'}`)};openDetail.refresh()}
    if(isExternal&&providerResult.episodes?.length)mountEpisodeList($('#episodeBlock'),{heading:'회차',episodes:providerResult.episodes,anime:a,onPlay:playProvider});
    if((isReAnime||a.provider==='miruro')&&a.related?.length){const groups=new Map();a.related.forEach(item=>{const name=relationLabel(item.relationType)||'관련 작품';if(!groups.has(name))groups.set(name,[]);groups.get(name).push(item)});renderRelated([...groups].map(([name,items])=>({name,items})))}
    mountDetailExtras(a,token);
    const showStats=stats=>{if(!stats||openDetail.token!==token)return;const el=$('#detailContent .detail-stats');el.textContent=`조회수 오늘 ${stats.day.toLocaleString()} · 주간 ${stats.week.toLocaleString()} · 월간 ${stats.month.toLocaleString()} · 전체 ${stats.total.toLocaleString()}`;el.classList.remove('hidden')};
    if(isLinkkf){
      window.lilac.linkkfExtras(normalize(a)).then(({stats,related})=>{if(openDetail.token!==token)return;showStats(stats);renderRelated(related||[])}).catch(()=>{});
      // Android records a view once the detail page has stayed open for 9 seconds, then refreshes the counters.
      setTimeout(()=>{if(openDetail.token===token&&dialog.open)window.lilac.linkkfRecordView(a.id).then(showStats).catch(()=>{})},9000);
    }
    const playLinkkf=(ep,episodes)=>{const episodeNumber=episodeNumberOf(ep)||1;closeDetailForPlayer();return resolveIntoPlayer(()=>window.lilac.linkkfResolve(ep),`${titleOf(a)} · ${episodeTitle(ep)}`,{episode:ep,subtitleTitle:titleOf(a),image:imageOf(a),seriesEpisodes:episodes,resolveKind:'linkkf',anime:normalize(a)},titleOf(a),episodeNumber)};
    // Linkkf episodes load with the page, like Android, so "재생" can resume the last played one.
    let linkkfServers=null;
    if(isLinkkf){
      const block=$('#episodeBlock'),playButton=$('.detail-play');playButton.disabled=true;playButton.innerHTML=playLabel('재생');block.innerHTML='<p class="episode-loading">Linkkf 회차 서버에 연결하는 중...</p>';
      window.lilac.linkkfEpisodes(a.id).then(servers=>{
        if(openDetail.token!==token)return;linkkfServers=servers;block.replaceChildren();
        if(!servers.length){block.innerHTML='<p class="episode-loading">등록된 회차가 없습니다.</p>';return}
        servers.forEach(server=>mountEpisodeList(block,{heading:server.name,episodes:server.episodes,anime:a,resolveKind:'linkkf',onPlay:ep=>playLinkkf(ep,server.episodes)}));
        openDetail.refresh=()=>{const target=linkkfResumeTarget(a,servers);if(target.episode){playButton.disabled=false;playButton.innerHTML=playLabel(`${episodeTitle(target.episode)} ${target.resume?'이어보기':'재생'}`)}};openDetail.refresh()
      }).catch(e=>{if(openDetail.token===token)block.innerHTML=`<p class="episode-loading">${escapeHtml(e.message)}</p>`});
    }
    $('.detail-play').onclick=async()=>{
      if(isExternal){const ep=resumeEpisode(a,providerResult.episodes||[]).episode;if(ep)await playProvider(ep);else toast(providerResult.unavailable?'현재 제공처에 영상이 없는 작품입니다.':'회차 목록을 불러오지 못했습니다. 작품 정보 버튼으로 제공처 상태를 확인해 주세요.');return;}
      if(!isLinkkf){closeDetailForPlayer();$('#playerTitle').textContent=titleOf(a);switchView('player');return;}
      const target=linkkfServers?linkkfResumeTarget(a,linkkfServers):null;if(target?.episode)await playLinkkf(target.episode,target.episodes);
    };
    $('.detail-save').onclick=e=>toggleLibrary(a,e.currentTarget);
    $('.detail-web')?.addEventListener('click',()=>window.lilac.openExternal(a.url));
  } catch(e){if(openDetail.token===token)$('#detailContent').innerHTML=`<div class="empty-state"><h3>정보를 불러오지 못했어요</h3><p>${escapeHtml(e.message)}</p></div>`;}
}

async function doSearch(query) {
  query=query.trim(); if(!query)return; switchView('search'); $('#pageSearch').value=query;
  // The page's title says what was searched (the header's search box, not one on the page, is where it was typed).
  $('#searchView .page-head h1').textContent=`“${query}”`;$('#searchView .page-head p').textContent=''; $('#searchStatus').textContent='검색 중...'; $('#searchGrid').replaceChildren();
  $('#filterMore').classList.add('hidden');if(state.source==='linkkf')$('#searchStatus').textContent='Linkkf 전체 목록에서 검색 중... (처음 검색은 목록을 받느라 조금 걸립니다)';
  const searchToken=(doSearch.token||0)+1;
  const search=text=>PROVIDER_SOURCES.includes(state.source)?window.lilac.providerCatalog(state.source,text):state.source==='linkkf'?window.lilac.linkkfSearch(text):window.lilac.search(text);
  try{
    // The other-language lookup runs alongside the first search.
    // Re:Anime / Animenosub: a Korean query also matches the Korean names of the whole catalog (main process index); those come first.
    const localPromise=['reanime','animenosub'].includes(state.source)&&/[가-힣]/.test(query)?window.lilac.catalogKoreanSearch(state.source,query).catch(()=>[]):Promise.resolve([]);
    // Animenosub's and Miruro's own searches are English only (Animenosub returns its newest posts for a Korean query).
    const serverSearch=text=>['animenosub','miruro'].includes(state.source)&&/[가-힣]/.test(text)?Promise.resolve({data:[]}):search(text);
    const token=doSearch.token=searchToken,variantsPromise=window.lilac.titleVariants(query).catch(()=>[]),[result,local]=await Promise.all([serverSearch(query),localPromise]);if(token!==doSearch.token)return;const localIds=new Set(local.map(a=>String(a.mal_id)));let data=[...local,...(result.data||[]).filter(a=>!localIds.has(String(a.mal_id)))];renderCards('#searchGrid',data);const firstStatus=`“${query}” 검색 결과 ${data.length}${result.total?` / ${result.total}`:''}개`;
    // Nothing yet (a Korean query on an English-only site): the other-language names are still being looked up.
    $('#searchStatus').textContent=data.length?firstStatus:'다른 언어 제목으로 찾는 중...';
    // Korean and English names both work: the query is also searched under its other-language titles.
    const variants=await variantsPromise;if(token!==doSearch.token)return;if(!variants.length){$('#searchStatus').textContent=firstStatus;return}
    // Six searches at a time: a short query can match many known titles.
    const lists=[];let next=0;await Promise.all(Array.from({length:6},async()=>{while(next<variants.length){const text=variants[next++];lists.push(await search(text).then(r=>r.data||[]).catch(()=>[]))}}));
    const extra=lists.flat(),seen=new Set(data.map(a=>String(a.mal_id)));
    const added=extra.filter(a=>!seen.has(String(a.mal_id))&&seen.add(String(a.mal_id)));if(token!==doSearch.token)return;if(!added.length){$('#searchStatus').textContent=firstStatus;return}
    data=[...data,...added];$('#searchGrid').append(...added.map(card));$('#searchStatus').textContent=`“${query}” 검색 결과 ${data.length}개 (${variants.length>3?`${variants.slice(0,3).join(', ')} 외 ${variants.length-3}개`:variants.join(', ')} 포함)`;
  }
  catch(e){if(doSearch.token===searchToken)$('#searchStatus').textContent=`검색 실패: ${String(e.message||e).replace(/^Error invoking remote method '[^']+': (?:Error: )?/,'')}`;}
}

function showPendingPlayer(name,context={}){
  const requestId=++playbackRequestId,video=$('#video');
  if(hlsPlayer){hlsPlayer.destroy();hlsPlayer=null;}
  video.pause();video.removeAttribute('src');video.load();
  currentPlaybackContext={...context,resolving:true};clearSubtitle();renderSubtitleSheet();skipSegments=[];activeSkip=null;currentHistoryKey=null;
  enterPlayer();showPlayerControls();
  $('#immersivePlayer').classList.remove('is-playing');$('#playerEmpty').classList.remove('hidden');
  $('#playerEmpty p').textContent='영상 서버에 연결하고 있어요';$('#playerTitle').textContent=name;updatePlayerTitle();$('#playerMeta').textContent='재생 준비 중';
  $('#downloadStatus').textContent='영상 주소를 확인하는 중...';$('#subtitleState').textContent='영상 연결 후 자막을 확인합니다.';renderSubtitleTracks();
  return requestId;
}


// Animenosub / Miruro: SUB servers have English burned in, RAW ones none. A server picked in the player is used again;
// otherwise RAW when this episode has a Korean subtitle (saved, or found online within 8 s), else SUB. A show whose
// earlier episode had one found online goes RAW at once, without waiting for the search.
const videoServerKey=provider=>`${provider||'animenosub'}Server`;
const KOREAN_SHOWS_KEY='koreanSubtitleShows';
function koreanShows(){try{return JSON.parse(localStorage.getItem(KOREAN_SHOWS_KEY)||'[]')}catch{return []}}
// resolve: how the stream is asked for (the next episode made ready ahead asks without touching the playing one's).
async function resolveWithVideoServer(episode,koreanSearch,anime,failedServers=[],resolve=request=>window.lilac.providerResolve(request)){
  const picked=localStorage.getItem(videoServerKey(episode.provider))||'';let prefer='sub';
  const show=anime?.id?`${anime.provider||episode.provider}:${anime.id}`:'';
  koreanSearch.then(found=>{if(!found||!show)return;const list=koreanShows().filter(key=>key!==show);list.unshift(show);try{localStorage.setItem(KOREAN_SHOWS_KEY,JSON.stringify(list.slice(0,300)))}catch{}});
  if(!picked){
    const saved=await window.lilac.savedSubtitles(episodeRef(episode)).catch(()=>[]);
    if(saved.some(entry=>entry.source!=='provider')||(show&&koreanShows().includes(show)))prefer='raw';
    else{
      // The stream is asked for while the subtitle search runs, not after it (it took 2-8 s): a clean video (RAW, or
      // Miruro's SOFT with its subtitle apart) suits either answer and plays at once. Only an English-burned one waits
      // for the search, and is asked for again as RAW when a Korean subtitle is found.
      const korean=Promise.race([koreanSearch,new Promise(resolve=>setTimeout(()=>resolve(null),8000))]);
      const first=await resolve({...episode,server:'',prefer:'sub',failedServers}).catch(error=>({error}));
      const kind=first.servers?.find(server=>server.label===first.server)?.kind;
      if(!first.error&&['raw','soft'].includes(kind))return first;
      if(!await korean){if(first.error)throw first.error;return first}
      prefer='raw';
    }
  }
  return resolve({...episode,server:picked,prefer,failedServers});
}
// The first answer that found something of several searches, or null when none did.
function firstFound(...searches){return new Promise(resolve=>{let left=searches.length;if(!left)resolve(null);for(const search of searches)Promise.resolve(search).then(value=>{if(value)resolve(value);else if(!--left)resolve(null)},()=>{if(!--left)resolve(null)})})}
// Whether the other sites have a Korean track of an episode (see crossSiteTracksFor).
function otherSiteKorean(episode,anime){return firstFound(crossSiteTracksFor(episode,anime).then(result=>(result?.tracks||[]).some(isKoreanTrack)?{source:'track'}:null,()=>null),koreanSiteTracksFor(episode,anime).then(list=>list.some(isKoreanTrack)?{source:'track'}:null,()=>null))}
async function resolveIntoPlayer(resolver,name,context={},subtitleTitle='',episode=1){
  const requestId=showPendingPlayer(name,context);
  const searchTitle=subtitleTitle||context.subtitleTitle||name.split(' · ')[0];
  const blogSearch=['ohli24','linkani'].includes(context.episode?.provider)?Promise.resolve(null):onlineSubtitleFor(searchTitle,episode,context.anime?{provider:context.anime.provider,id:context.anime.id,title:context.anime.title||context.anime.title_english||'',anilistId:context.anime.anilistId||null,malId:context.anime.malId||null}:null).catch(()=>null);
  // The other sites' tracks are asked at once too: a Korean one is a Korean subtitle for the video server's choice.
  const koreanSearch=firstFound(blogSearch,otherSiteKorean(context.episode,context.anime));
  try{
    // A download whose video is not there (moved, the drive unplugged) plays online instead.
    const job=context.episode?jobByRef(episodeRef(context.episode)):null,downloaded=job&&!job.missing?job:null;
    // A stream made ready ahead (다음 화 미리 준비 > 영상) is played when it still answers, else found again.
    const ready=context.episode&&!context.miruroFailedServers?.length?preparedStreams.get(episodeRef(context.episode)):null;if(context.episode){preparedStreams.delete(episodeRef(context.episode));if(preparedNext===episodeRef(context.episode))preparedNext=null}
    const prepared=ready&&!downloaded&&await window.lilac.streamAlive(ready.url,ready.headers||{}).catch(()=>false)?ready:null;if(requestId!==playbackRequestId)return;
    if(prepared)await window.lilac.useEpisodeStream(context.episode,prepared);
    const stream=downloaded?.status==='completed'?{...await window.lilac.playDownload(downloaded.id),downloaded:true}:prepared||(['animenosub','miruro'].includes(context.episode?.provider)?await resolveWithVideoServer(context.episode,koreanSearch,context.anime,context.miruroFailedServers||[]):await resolver());
    if(requestId!==playbackRequestId)return;
    const offlineEpisodes=downloaded?.status==='completed'?downloadedSeries(downloaded):[];
    play(stream.url,name,{...context,seriesEpisodes:offlineEpisodes.length?offlineEpisodes:context.seriesEpisodes,streamHeaders:stream.headers||{},offline:Boolean(downloaded?.status==='completed'),hls:Boolean(stream.hls)});
    if(downloaded?.status==='completed')$('#downloadStatus').textContent='다운로드한 영상 재생 중';
    currentPlaybackContext.subtitleTracks=stream.subtitleTracks||[];currentPlaybackContext.subtitleReferer=stream.referer||'';renderSubtitleTracks();loadMissingSubtitleTracks();
    currentPlaybackContext.videoServers=stream.servers||[];currentPlaybackContext.videoServer=stream.server||'';if(typeof renderVideoServers==='function')renderVideoServers();
    ensureSubtitle(stream,searchTitle,episode);
  }catch(error){
    if(requestId!==playbackRequestId)return;
    // IPC errors arrive as "Error invoking remote method '…': Error: <message>".
    const message=String(error?.message||'영상 서버에 연결하지 못했습니다.').replace(/^Error invoking remote method '[^']+': (?:Error: )?/,'');
    $('#playerEmpty').classList.remove('hidden');$('#playerEmpty p').textContent='영상을 불러오지 못했어요';
    $('#playerMeta').textContent='뒤로 가서 다른 회차를 선택해 주세요';$('#downloadStatus').textContent=message;
    toast(`재생 실패: ${message}`);
  }
}

function play(src,name='직접 재생',context={}) {
  pendingResumeSeconds=Number.isFinite(context.resumeSeconds)?Math.max(0,context.resumeSeconds):null;
  ++playbackRequestId;resetAutoSkipState();const video=$('#video');currentPlaybackContext={...context,currentUrl:src};cancelOtherEpisodeTranslations();window.lilac.cancelSubtitleSync?.();clearSubtitle();renderSubtitleSheet();skipSegments=[];activeSkip=null;activeSkipKey=null;opEdAnalysisKey=null;if(hlsPlayer){hlsPlayer.destroy();hlsPlayer=null;} video.removeAttribute('src');
  enterPlayer();setPlayerLocked(false);showPlayerControls();updateEpisodeButtons();$('#playerEmpty').classList.remove('hidden');$('#subtitleState').textContent='온라인 자막을 확인하는 중...';
  const isHls=/\.m3u8(?:$|\?)/i.test(src)||/\/__flix\//i.test(src)||Boolean(context.hls);
  if(isHls&&window.Hls?.isSupported()){
    hlsPlayer=new Hls({
      enableWorker:true,
      lowLatencyMode:false,
      startFragPrefetch:true,
      maxBufferLength:60,
      maxMaxBufferLength:60,
      maxBufferSize:1024*1024*1024,
      backBufferLength:10,
      maxBufferHole:.5,
      highBufferWatchdogPeriod:2,
      manifestLoadingTimeOut:context.episode?.provider==='miruro'?15000:120000,
      levelLoadingTimeOut:context.episode?.provider==='miruro'?15000:120000,
      fragLoadingTimeOut:context.episode?.provider==='miruro'?15000:120000,
      manifestLoadingMaxRetry:context.episode?.provider==='miruro'?2:6,
      levelLoadingMaxRetry:context.episode?.provider==='miruro'?2:6,
      fragLoadingMaxRetry:context.episode?.provider==='miruro'?2:6
    });
    hlsPlayer.loadSource(src);
    hlsPlayer.attachMedia(video);
    $('#downloadStatus').textContent='영상 재생목록을 불러오는 중...';
    hlsPlayer.on(Hls.Events.MANIFEST_PARSED,()=>{applyDefaultQuality();renderQualityChoices();scheduleOpEdAnalysis();$('#downloadStatus').textContent='재생하며 60초 앞까지 불러오는 중';video.play().catch(()=>{})});
    hlsPlayer.on(Hls.Events.LEVEL_SWITCHED,()=>{if(playerSettingsOpen())renderQualityChoices()});
    hlsPlayer.on(Hls.Events.FRAG_BUFFERED,()=>{if(!video.paused)$('#downloadStatus').textContent='재생 중 · 앞부분 계속 불러오는 중'});
    // Recover instead of stopping. FlixCloud segments do not always start on a keyframe and some
    // contain none, so playback cannot start inside them after a seek or resume ("Found no media").
    // Such a fragment only plays when it is loaded right after the one before it, so the video buffer is
    // dropped from a fragment before it and that stretch is loaded again in order; if the fragment it restarts
    // from has no keyframe either, the restart goes one further back. Only seeking back (without dropping) left
    // the earlier fragments buffered, so the failing one alone was asked for again and failed for good: the
    // same seconds over and over, then nothing at all (그랑블루 9화, fragments 39 and 40 have no keyframe).
    // After 8 fragments back the failing one is jumped over.
    const recovery={network:0,media:0,anchor:null,back:0,lastSn:null};
    hlsPlayer.on(Hls.Events.FRAG_CHANGED,(_,{frag})=>{recovery.network=0;recovery.media=0;if(recovery.anchor!==null&&frag.sn>recovery.anchor){recovery.anchor=null;recovery.back=0}});
    hlsPlayer.on(Hls.Events.FRAG_BUFFERED,(_,{frag})=>{if(frag.type==='main'&&frag.sn!==recovery.lastSn)recovery.lastSn=null});
    hlsPlayer.on(Hls.Events.ERROR,(_,data)=>{
      if(!hlsPlayer)return;
      if(data.details===Hls.ErrorDetails.FRAG_PARSING_ERROR&&data.frag?.type==='main'){
        // hls.js asks for a failed fragment again by itself before the restart takes effect; those are not counted.
        if(recovery.lastSn===data.frag.sn&&!data.fatal)return;
        recovery.lastSn=data.frag.sn;
        const sn=data.frag.sn,fragments=hlsPlayer.levels[data.frag.level]?.details?.fragments||[];
        if(recovery.anchor===null||sn>recovery.anchor||sn<recovery.anchor-recovery.back){recovery.anchor=sn;recovery.back=0}
        recovery.back++;
        const restart=recovery.back<=8&&fragments.find(frag=>frag.sn===recovery.anchor-recovery.back),failing=fragments.find(frag=>frag.sn===recovery.anchor);
        const from=restart?restart.start:failing?failing.start+failing.duration:null;
        if(!restart){recovery.anchor=null;recovery.back=0}
        if(from!==null){hlsPlayer.trigger(Hls.Events.BUFFER_FLUSHING,{startOffset:from,endOffset:Number.POSITIVE_INFINITY,type:'video'});video.currentTime=from+(restart?.05:.5);$('#downloadStatus').textContent=restart?'재생 위치를 맞추는 중...':'읽을 수 없는 구간을 건너뛰는 중...'}
        if(data.fatal)hlsPlayer.recoverMediaError();
        return;
      }
      if(!data.fatal)return;
      if(data.type===Hls.ErrorTypes.NETWORK_ERROR&&recovery.network<3){recovery.network++;$('#downloadStatus').textContent='영상 서버에 다시 연결하는 중...';hlsPlayer.startLoad();return}
      if(data.type===Hls.ErrorTypes.MEDIA_ERROR&&recovery.media<3){recovery.media++;if(recovery.media===2)hlsPlayer.swapAudioCodec();$('#downloadStatus').textContent='재생 오류를 복구하는 중...';hlsPlayer.recoverMediaError();return}
      {const detail=data.details||data.type||'unknown',status=data.response?.code||data.response?.status||'',reason=data.reason||data.error?.message||'';const message=[detail,status&&`HTTP ${status}`,reason].filter(Boolean).join(' · ');$('#downloadStatus').textContent=`HLS 오류: ${message}`;toast(`HLS 재생 오류: ${message}`)}});
  }else video.src=src;
  $('#streamUrl').value=/^https?:/i.test(src)?src:'';$('#playerTitle').textContent=name;updatePlayerTitle();$('#playerMeta').textContent=context.episode?[episodeNumberOf(context.episode)?`${episodeNumberOf(context.episode)}화`:episodeTitle(context.episode),context.offline?'다운로드':SOURCE_LABELS[context.episode.provider||context.resolveKind||'']].filter(Boolean).join(' · '):'LilacAnime';$('#playerEmpty p').textContent='영상을 준비하고 있어요';$('#skipTitle').value=context.subtitleTitle||((name==='직접 재생')?'':name.split(' · ')[0]);if(context.episode)$('#skipEpisode').value=episodeNumberOf(context.episode)||1;video.volume=Math.max(0,Math.min(1,Number(localStorage.getItem('playerVolume')??1)));video.muted=localStorage.getItem('playerMuted')==='true';syncVolumeUI();video.playbackRate=Number($('#speed').value);if(!isHls)video.play().catch(()=>{});loadJimakuList();
  const historyKey=context.episode?`${context.episode.provider||context.resolveKind||'linkkf'}:${context.episode.url||context.episode.token||context.episode.id||context.episode.number}`:src;if(context.episode||!/^http:\/\/127\.0\.0\.1:\d+\/__flix\//i.test(src)){const previous=state.history.find(x=>(x.key||x.src)===historyKey),savedProgress=Number(context.resumeProgress??previous?.progress??0);pendingResumeProgress=savedProgress>0&&savedProgress<95?savedProgress:0;const syncedKey=LilacSync.fitId(historyKey);state.history=state.history.filter(x=>(x.key||x.src)!==historyKey&&(x.key||x.src)!==context.replacesHistory&&LilacSync.fitId(x.key||x.src||'')!==syncedKey);state.history.unshift({key:historyKey,src:context.episode?'':src,name,episode:context.episode||null,subtitleTitle:context.subtitleTitle||name.split(' · ')[0],image:context.image||previous?.image||'',comparisonEpisodes:context.comparisonEpisodes||previous?.comparisonEpisodes||[],anime:context.anime||previous?.anime||null,resolveKind:context.resolveKind||previous?.resolveKind||null,progress:savedProgress,...(previous?.watched||savedProgress>=WATCHED_PERCENT?{watched:true}:{}),updated:Date.now()});state.history=state.history.slice(0,300);currentHistoryKey=historyKey;store.set('history',state.history);renderContinue();applyPendingResume()}else{currentHistoryKey=null;pendingResumeProgress=0}
}
// Quotes too: the result also goes inside attributes (data-title-for="…", src="…"), where a " would end the value.
function escapeHtml(v=''){const d=document.createElement('div');d.textContent=v;return d.innerHTML.replace(/"/g,'&quot;').replace(/'/g,'&#39;');}
// Subtitle currently applied. ASS subtitles render through libass (ass-renderer.js) while
// "ASS 자막 효과" is on; the WebVTT copy is the simplified fallback, as on Android.
let currentSubtitle=null,subtitleFontPromise=null;
const SUBTITLE_SOURCE_LABELS={linkkf:'Linkkf',reanime:'Re:Anime',kairan:'Kairan',csora:'Csora',anissia:'Anissia',jimaku:'Jimaku',user:'사용자',provider:'제공',download:'다운로드',gemini:'AI 번역',whisper:'Whisper'};
function assEffectsEnabled(){return localStorage.getItem('assEffects')!=='false'}
// 기본 자막 폰트 (기본체 / 나눔고딕 / 명조체 or a font file) as {family, data}, shared by VTT and ASS.
function subtitleFontData(){subtitleFontPromise ||= window.lilac.defaultSubtitleFont(localStorage.getItem('subtitleFont')||'기본체',localStorage.getItem('subtitleFontPath')||'').then(font=>font?.data?{family:font.family,data:new Uint8Array(font.data)}:null).catch(()=>null);return subtitleFontPromise}
function assRendererReady(){return window.LilacAss?Promise.resolve(window.LilacAss):new Promise(resolve=>window.addEventListener('lilac-ass-ready',()=>resolve(window.LilacAss),{once:true}))}
// Chromium keeps drawing the cue that was on screen when its <track> is removed (the next episode then shows the last
// line of the previous one until subtitles are switched off and on), so the tracks are turned off first.
function clearSubtitle(){currentSubtitle=null;const video=$('#video');for(const track of video.textTracks)track.mode='disabled';video.querySelectorAll('track').forEach(x=>x.remove());window.LilacAss?.destroy()}
function setVttVisible(){const track=$('#video').textTracks[0];if(track)track.mode=$('#subtitleEnabled').checked&&!currentSubtitle?.assRendering?'showing':'hidden'}
// 자막 크기 applies to ASS too (GitHub issue #27): TMDB finds the Korean blog subtitles (Kairan, Csora, Anissia), and those
// are mostly ASS, drawn by libass in the file's own sizes, so moving the slider changed nothing on screen.
const assFontScale=()=>Math.min(3,Math.max(.3,Number(localStorage.getItem('subtitleSize')||100)/100));
async function renderAssSubtitle(){
  const subtitle=currentSubtitle;if(!subtitle?.assUrl)return;
  if(!assEffectsEnabled()){subtitle.assRendering=false;window.LilacAss?.destroy();setVttVisible();return}
  try{
    const [ass,font]=await Promise.all([assRendererReady(),subtitleFontData()]);if(currentSubtitle!==subtitle)return;
    subtitle.assRendering=true;setVttVisible();
    await ass.attach($('#video'),{subUrl:subtitle.assUrl,fonts:subtitle.fonts||[],defaultFont:font,offsetMs:Number(localStorage.getItem('subtitleSync')||0),visible:$('#subtitleEnabled').checked,fontScale:assFontScale()});
  }catch{if(currentSubtitle===subtitle){subtitle.assRendering=false;setVttVisible();toast('ASS 자막 효과를 적용하지 못해 단순 자막으로 표시합니다.')}}
}
// options: {path, assUrl, assPath, fonts, source, saved}. A source+path is remembered per episode.
// A machine translation is shown as plain cues, like any VTT (0.4.25 and 0.4.26 saved one as ASS too, drawn with the
// source's positions and effects: that copy is not used).
function attachSubtitle(src,label='자막',options={}){
  if(options.source==='gemini')options={...options,assUrl:null,assPath:null,fonts:[]};
  const video=$('#video');clearSubtitle();const subtitle={src,label,...options,assRendering:false};currentSubtitle=subtitle;if(KOREAN_SOURCES.includes(options.source))currentPlaybackContext.koreanFound=true;
  const track=document.createElement('track');track.kind='subtitles';track.label=label;track.srclang='ko';track.src=src;track.default=true;video.append(track);
  track.addEventListener('load',()=>{if(currentSubtitle!==subtitle)return;applyVttLayout();setVttVisible();if(translating?.lines&&translating.path===subtitle.path)showTranslatedLines([]);if(!translatingNow())$('#subtitleState').textContent=`${label} 적용됨${subtitle.assUrl&&assEffectsEnabled()?' · ASS 효과':''}`;toast(options.notice||`${label}을 적용했습니다.`);checkSubtitleSync(subtitle)});
  track.addEventListener('error',()=>{if(currentSubtitle===subtitle)$('#subtitleState').textContent='자막 파일을 불러오지 못했습니다.'});
  renderAssSubtitle();
  if(options.source==='user')fetch(src).then(response=>response.text()).then(text=>{const body=text.replace(/^WEBVTT.*$/m,'').replace(/\d{2}:\d{2}[:.,\d]* --> [^\n]*/g,''),count=pattern=>(body.match(pattern)||[]).length,hangul=count(/[가-힣]/g);subtitle.korean=hangul>count(/[぀-ヿ一-龯a-zA-Z]/g);if(currentSubtitle===subtitle)renderSubtitleSheet()}).catch(()=>{});
  if(options.source&&options.path&&!options.saved)rememberSubtitle(subtitle);else renderSubtitleSheet();if(typeof renderDiscoveredFonts==='function')renderDiscoveredFonts();
}

// A series whose Korean subtitle (a fansub, the site's Korean track) the user set aside for a machine translation,
// by pressing 번역 while it was there: its next episodes open with the machine translation. Picking a Korean subtitle
// again (its source, a saved one, the Korean offer, a Korean track) ends it.
const KOREAN_SOURCES=['kairan','csora','anissia','linkkf'];
const seriesKey=()=>{const anime=currentPlaybackContext.anime;return anime?.id?`${anime.provider||''}:${anime.id}`:''};
function aiSeries(){try{return JSON.parse(localStorage.getItem('aiSubtitleSeries')||'{}')||{}}catch{return {}}}
const prefersAiSubtitle=()=>Boolean(seriesKey()&&aiSeries()[seriesKey()]);
function preferAiSubtitle(on){const key=seriesKey();if(!key)return;const all=aiSeries();if(on)all[key]=Date.now();else if(all[key])delete all[key];else return;try{localStorage.setItem('aiSubtitleSeries',JSON.stringify(all))}catch{}}
// The series' last picks, for its next episodes while 설정 > 자막 자동 번역 is on: the side whose button translated it
// last (one episode done with 내 PC로 번역 keeps the local AI, also with the API set in 설정, so the episode made ready
// ahead by it is the one shown) and the Jimaku file picked by hand (the next episodes take the file of the same release).
function seriesPicks(){try{return JSON.parse(localStorage.getItem('seriesSubtitlePick')||'{}')||{}}catch{return {}}}
const seriesPick=()=>seriesPicks()[seriesKey()]||{};
function rememberSeriesPick(change){const key=seriesKey();if(!key)return;const all=seriesPicks();all[key]={...all[key],...change,at:Date.now()};try{localStorage.setItem('seriesSubtitlePick',JSON.stringify(all))}catch{}}
const engineSide=result=>result.engine==='로컬 AI'?'local':'cloud';
// Android SubtitleStore parity: subtitles are remembered per episode and source.
function subtitleStoreKey(){const episode=currentPlaybackContext.episode;return episode?episodeRef(episode):''}
async function rememberSubtitle(subtitle){const key=subtitleStoreKey();if(!key)return;try{await window.lilac.saveSubtitle(key,{source:subtitle.source,label:subtitle.label,path:subtitle.path,assPath:subtitle.assPath||null,fonts:subtitle.fonts||[],from:subtitle.from||null,fromName:subtitle.fromName||''})}catch{}renderSubtitleSheet()}
// A saved Re:Anime / Miruro track is matched to its track by name ("Re:Anime English (Dialogue) 자막"), so the list marks it and 번역 knows it.
function applySavedSubtitle(entry){if(entry.source==='jimaku')return applySavedJimaku(entry);if(entry.source==='reanime'){const track=(currentPlaybackContext.subtitleTracks||[]).find(item=>entry.label===`${trackLabel(item)} ${item.label} 자막`);if(track)currentPlaybackContext.selectedSubtitleTrack=track.url}currentSubtitlePath=entry.path;attachSubtitle(entry.url,entry.label,{path:entry.path,assUrl:entry.assUrl,assPath:entry.assPath,fonts:entry.fonts,source:entry.source,from:entry.from||null,fromName:entry.fromName||'',saved:true})}
// The subtitle sheet: the chip of the source on screen is lit (a machine translation lights AI 번역), the list of the
// source picked last opens under the chips (Re:Anime / Miruro tracks, Jimaku files, Anissia makers; else the one of the
// subtitle on screen), and one 번역 row is shown while a Japanese or English subtitle is on (or a translation runs).
// The episode's saved subtitles are reached through their chips (a chip takes its saved subtitle first).
// The chip pressed last stays lit until the subtitle on screen changes (Jimaku only opens its list until a file is
// picked); then the chip of the subtitle on screen is.
function activeSubtitleSource(){const context=currentPlaybackContext;if(context.pressedSource&&context.pressedFor===currentSubtitle)return context.pressedSource;
  // AI 번역 pressed: lit while its translation runs, though the Japanese file it translates is on screen meanwhile.
  if(context.pressedSource==='ai'&&translatingNow())return 'ai';const source=currentSubtitle?.source||'';return source==='gemini'?'ai':source}
function pressSubtitleSource(source){Object.assign(currentPlaybackContext,{pressedSource:source,pressedFor:currentSubtitle,manualSubtitle:true})}
function openSheet(){const picked=currentPlaybackContext.sheetSource;return picked!==undefined?picked:['reanime','jimaku','anissia'].includes(currentSubtitle?.source)?currentSubtitle.source:null}
function translatableSubtitle(){const source=currentSubtitle?.source;if(source==='jimaku')return currentPlaybackContext.jimakuSubtitle?'jimaku':null;if(source==='user')return currentSubtitle.korean?null:'user';if(source==='whisper')return 'whisper';if(source!=='reanime')return null;const track=(currentPlaybackContext.subtitleTracks||[]).find(item=>item.url===currentPlaybackContext.selectedSubtitleTrack);return track&&!isKoreanTrack(track)?'track':null}
// A machine translation on screen whose source file is still there can be made again (다시 번역): the saved one is
// passed over and the new one takes its place, by the API or the local AI.
function retranslatable(){return currentSubtitle?.source==='gemini'&&currentSubtitle.from?currentSubtitle:null}
function labelTranslateButtons(){
  const again=Boolean(retranslatable()),ro=translationSettings?.cloudRo||'로';
  for(const [button,text] of [[$('#translateNow'),again?`${cloudName()}${ro} 다시 번역`:`${cloudName()}${ro} 한국어 번역`],[$('#translateNowLocal'),again?'내 PC(로컬 AI)로 다시 번역':'내 PC(로컬 AI)로 번역']]){button.dataset.label=text;if(!button.dataset.run)button.textContent=text}
}
function renderSubtitleSheet(){
  $$('#psSubtitleSources button').forEach(button=>button.classList.toggle('selected',button.dataset.source===activeSubtitleSource()));
  $('#subtitleTranslateRow').classList.toggle('hidden',!translatableSubtitle()&&!retranslatable()&&!['#translateNow','#translateNowLocal'].some(id=>$(id).dataset.run));labelTranslateButtons();
  renderSubtitleTracks();renderJimaku();if(typeof renderAnissiaMakers==='function')renderAnissiaMakers();renderSyncButton();
}
// Kairan → Csora → Anissia (the preferred one first), started while the stream is still being resolved so the
// result is usually ready when playback starts. One search per title and episode. The three are asked at once and
// taken in that order, so a miss on the first no longer waits for the next search to start.
let onlineSubtitleSearch=null;
function onlineSubtitleFor(title,episode,anime){
  const key=`${title}|${episode}`;if(onlineSubtitleSearch?.key===key)return onlineSubtitleSearch.promise;
  const preferred=localStorage.getItem('subtitleSource')||'reanime',online=['kairan','csora','anissia'],sources=online.includes(preferred)?[preferred,...online.filter(x=>x!==preferred)]:online;
  const searches=sources.map(source=>window.lilac.findSubtitle(source,title,episode,anime).then(result=>({source,result}),()=>null));
  const promise=(async()=>{for(const search of searches){const found=await search;if(found)return found}return null})();
  onlineSubtitleSearch={key,promise};
  promise.then(found=>{if(!found&&onlineSubtitleSearch?.promise===promise)onlineSubtitleSearch=null});
  return promise;
}
function attachOnlineSubtitle({source,result}){currentSubtitlePath=result.path;attachSubtitle(result.url,communityLabel(source,result),{path:result.path,assUrl:result.assUrl,assPath:result.assPath,fonts:result.fonts,source})}
// The subtitle playing is not Korean (a saved Jimaku file, a saved stream subtitle): offer a Korean one when it
// turns up. A Korean one already playing (the stream's own track, a saved or translated file) is left alone.
async function offerKoreanSubtitle(title,episode,requestId,current){
  const found=await onlineSubtitleFor(title,episode,subtitleSearchAnime());
  if(!found||requestId!==playbackRequestId||currentSubtitle!==current)return;
  const name=communityLabel(found.source,found.result).replace(/ 자막$/,'');
  const box=$('#subtitleOffer');$('#subtitleOfferText').textContent=`한국어 자막(${name})을 찾았어요. 바꿀까요?`;
  box.classList.remove('hidden');clearTimeout(offerKoreanSubtitle.timer);offerKoreanSubtitle.timer=setTimeout(()=>box.classList.add('hidden'),20000);
  $('#subtitleOfferApply').textContent='바꾸기';$('#subtitleOfferDismiss').textContent='그대로';$('#subtitleOfferDismiss').classList.remove('hidden');$('#subtitleOfferApply').onclick=()=>{box.classList.add('hidden');if(requestId===playbackRequestId){currentPlaybackContext.manualSubtitle=true;currentPlaybackContext.localSubtitlePath='';preferAiSubtitle(false);attachOnlineSubtitle(found)}};
  $('#subtitleOfferDismiss').onclick=()=>box.classList.add('hidden');
}
// 자막 싱크 맞추기: ffsubsync (in the main process) matches the subtitle on screen to the episode's audio and gives a
// retimed copy, put on screen and saved as "<name> · 자동 싱크". Every subtitle put on is run through it in the
// background (설정 싱크가 어긋나면 자동으로 맞추기), and changed only when its two matches agree on 0.3 s or more (see
// subtitle-sync.cjs); otherwise it stays as it is without a word. (A first check over a few minutes of audio levels
// was dropped: with music under the talk, Toradora! 1, it could not tell.) A change is told in the box under the
// player, with 되돌리기.
// The 자막 싱크 setting goes back to 0 with it, since the copy is matched as it is (되돌리기 puts it back).
// A subtitle still being translated (Jimaku with 자동 번역) is checked too. Synced then, its cues are shown moved
// (timeFix, see applyVttLayout) while the translated lines come in on them, and the fix is kept by its file (syncFixes)
// so the translation gets it when it is done, without running ffsubsync again.
let subtitleSyncRun=null;const syncChecked=new Set(),syncFixes=new Map();
const SYNCED=' · 자동 싱크';
function syncableSubtitle(){const subtitle=currentSubtitle;return subtitle?.path&&/^(https?|file):/i.test(currentPlaybackContext.currentUrl||'')?subtitle:null}
function renderSyncButton(){const button=$('#autoSyncSubtitle');if(!button||subtitleSyncRun)return;button.disabled=!syncableSubtitle();button.textContent='음성에 맞춰 싱크 맞추기'}
window.lilac.onSubtitleSyncStatus?.(({message,progress})=>{if(!subtitleSyncRun)return;const text=`${message}${progress!=null?` ${Math.round(progress*100)}%`:''}`;$('#subtitleState').textContent=text;$('#autoSyncSubtitle').textContent=`${text} · 눌러서 취소`});
// The box under the player after a sync: auto-dismisses as a toast (~2 s) by default while keeping 되돌리기 available.
function showSyncDone(text,undo,{duration=2000,showDismiss=false}={}){
  const box=$('#subtitleOffer'),dismiss=$('#subtitleOfferDismiss');$('#subtitleOfferText').textContent=text;box.classList.remove('hidden');
  clearTimeout(offerKoreanSubtitle.timer);offerKoreanSubtitle.timer=setTimeout(()=>box.classList.add('hidden'),duration);
  $('#subtitleOfferApply').textContent='되돌리기';$('#subtitleOfferApply').onclick=()=>{box.classList.add('hidden');if(!undo())toast('이미 다른 자막으로 바뀌어 되돌릴 수 없습니다.')};
  dismiss.classList.toggle('hidden',!showDismiss);
  if(showDismiss){dismiss.textContent='확인';dismiss.onclick=()=>box.classList.add('hidden')}
}
// The site's own dialogue track (Re:Anime / Miruro), timed to this video, to match against instead of the audio: a
// full one ("Full Subtitles", "Dialogue") first, never signs, songs, forced or dubbed ones (Dubtitle, AI: timed to the
// dub). Not for the site's own track on screen (it is the reference itself) or when none can be read.
// The site's tracks to choose the reference from (the main process takes the one with the most spoken lines, by their
// content: Demon Slayer's "English (S&S)" was taken by its name before "English (Dialog - ENG)"): up to four, the
// ones named as dialogue first and the ones named as signs or songs left out.
async function syncReferences(subtitle){
  if(subtitle.source==='reanime')return [];
  const name=track=>`${track.label||''} ${track.language||''}`;
  // Another site's tracks (crossSite) are timed for that site's video: they are no reference for this one.
  const tracks=(currentPlaybackContext.subtitleTracks||[]).filter(track=>!track.crossSite&&!/signs|songs|s&s|forced|dubtitle|\(ai\)|\bai\b|commentary/i.test(name(track)))
    .sort((a,b)=>Number(/full|dialog/i.test(name(b)))-Number(/full|dialog/i.test(name(a)))).slice(0,4);
  const files=[];
  // With its ASS (when the track is one), whose styles tell its opening, ending and sign lines from the spoken ones.
  for(const track of tracks){try{const file=await trackFile(track);if(file?.path)files.push({path:file.path,assPath:file.assPath||null})}catch{}}
  return files;
}
// How a sync moved the lines: "1.05초 앞당김", or by segments "0:00~ 1.01초 앞당김 · 2:08~ 89.25초 늦춤".
function syncMoved(result){
  const say=shift=>`${Math.abs(shift).toFixed(2)}초 ${shift<0?'앞당김':'늦춤'}`,clock=time=>`${Math.floor(time/60)}:${String(Math.floor(time%60)).padStart(2,'0')}`;
  return result.segments?.length>1?`구간별 ${result.segments.map(segment=>`${clock(segment.from)}~ ${say(segment.shift)}`).join(' · ')}`:say(result.offset);
}
// auto: started by itself for the subtitle put on, not by the button: it says nothing unless it changes the subtitle.
async function runSubtitleSync(auto=false){
  if(subtitleSyncRun){if(!auto)window.lilac.cancelSubtitleSync();return}
  const subtitle=syncableSubtitle();if(!subtitle){if(!auto)toast('싱크를 맞출 자막이 없습니다.');return}
  const requestId=playbackRequestId,button=$('#autoSyncSubtitle');subtitleSyncRun={subtitle};button.disabled=false;button.textContent='싱크 맞추는 중 · 눌러서 취소';if(!auto)$('#subtitleOffer').classList.add('hidden');
  if(auto)$('#subtitleState').textContent='자막 싱크 확인 중...';
  const quiet=()=>{if(currentSubtitle===subtitle&&!translatingNow())$('#subtitleState').textContent=`${subtitle.label} 적용됨`};
  try{
    // chapters: the opening and ending found for the episode (AniSkip), where a sync against the audio may split.
    const references=await syncReferences(subtitle),chapters=(skipSegments||[]).filter(item=>['op','ed'].includes(item.type)).map(({type,startTime,endTime})=>({type,startTime,endTime}));
    const result=await window.lilac.syncSubtitle({videoUrl:currentPlaybackContext.currentUrl,headers:currentPlaybackContext.streamHeaders||{},subtitlePath:subtitle.path,assPath:subtitle.assPath||null,timingPath:subtitle.from||null,references,chapters,duration:playbackDuration()});
    if(result?.canceled){if(!auto)toast('자막 싱크 맞추기를 취소했습니다.');quiet();return}
    if(requestId!==playbackRequestId||currentSubtitle!==subtitle){
      // Its translation came on meanwhile (timed as this file): the translation gets its own run.
      if(requestId===playbackRequestId&&currentSubtitle?.from===subtitle.path){syncChecked.delete(subtitle.path);checkSubtitleSync(currentSubtitle)}
      return;
    }
    // No candidate fits clearly better than the subtitle as it is: it stays.
    if(result.unchanged){quiet();if(!auto)toast('자막 싱크가 이미 잘 맞아요');return}
    syncChecked.add(result.path);
    const offset=result.offset,moved=syncMoved(result);
    const manual=Number(localStorage.getItem('subtitleSync')||0);if(manual)setSubtitleSync(0);
    const done=`자막 싱크를 ${auto?'자동으로 ':''}맞췄어요 (${moved}${result.method==='track'?' · 사이트 자막 기준':''}${manual?' · 수동 싱크 0으로':''})`;
    if(translating?.path===subtitle.path){
      const fix={offset,scale:result.scale,segments:result.segments||null};syncFixes.set(subtitle.path,fix);subtitle.timeFix=fix;applyVttLayout();window.LilacAss?.setOffset(Math.round(offset*1000));
      showSyncDone(`${done} · 번역이 끝나면 번역 자막에도 적용돼요`,()=>{
        if(syncFixes.get(subtitle.path)!==fix||currentSubtitle!==subtitle)return false;
        syncFixes.delete(subtitle.path);subtitle.timeFix=null;if(manual)setSubtitleSync(manual);else{applyVttLayout();window.LilacAss?.setOffset(0)}
        toast('자막 싱크를 원래대로 되돌렸습니다.');return true;
      });
      return;
    }
    if(currentSubtitlePath===subtitle.path)currentSubtitlePath=result.path;
    if(subtitle.source==='jimaku'&&currentPlaybackContext.jimakuSubtitle?.path===subtitle.path)currentPlaybackContext.jimakuSubtitle={...currentPlaybackContext.jimakuSubtitle,path:result.path};
    attachSubtitle(result.url,`${subtitle.label.replace(SYNCED,'')}${SYNCED}`,{path:result.path,assUrl:result.assUrl,assPath:result.assPath,fonts:subtitle.fonts||[],source:subtitle.source,from:subtitle.from||null,fromName:subtitle.fromName||'',notice:done});
    // 되돌리기: the subtitle as it was (remembered again, so it comes first for the episode) and the 자막 싱크 setting.
    const synced=currentSubtitle;
    showSyncDone(done,()=>{
      if(requestId!==playbackRequestId||currentSubtitle!==synced)return false;
      if(manual)setSubtitleSync(manual);
      if(currentSubtitlePath===result.path)currentSubtitlePath=subtitle.path;
      if(currentPlaybackContext.jimakuSubtitle?.path===result.path)currentPlaybackContext.jimakuSubtitle={...currentPlaybackContext.jimakuSubtitle,path:subtitle.path};
      attachSubtitle(subtitle.src,subtitle.label,{path:subtitle.path,assUrl:subtitle.assUrl,assPath:subtitle.assPath,fonts:subtitle.fonts||[],source:subtitle.source,from:subtitle.from||null,fromName:subtitle.fromName||'',notice:'자막 싱크를 원래대로 되돌렸습니다.'});
      return true;
    });
  }catch(error){if(requestId===playbackRequestId){
    // A result it could not be sure of (or a failed run) leaves the subtitle as it is: said only when asked by the button.
    const message=ipcMessage(error),unsure=/그대로 뒀어요/.test(message);if(auto||unsure)quiet();else $('#subtitleState').textContent='자막 싱크를 맞추지 못했습니다.';
    if(!auto)toast(unsure?`자막 싱크: ${message}`:`자막 싱크 맞추기 실패: ${message}`);
  }}
  finally{subtitleSyncRun=null;renderSyncButton();if(waitingSync){const next=waitingSync;waitingSync=null;checkSubtitleSync(next)}}
}
// Each subtitle put on is synced once in the background, as soon as it is on and the episode's length is known (for
// the audio's progress), or right after a sync still running. A translation is timed as the file it was made from,
// so it is not run again when that file was.
let waitingSync=null;
function checkSubtitleSync(subtitle){
  // A Whisper subtitle has its times from this episode's own speech, and so has a translation made from it: not synced.
  if(subtitle&&[subtitle.path,subtitle.from].some(file=>/[\\/]whisper[\\/][^\\/]+\.vtt$/i.test(file||'')))return;
  if(localStorage.getItem('subtitleSyncCheck')==='false'||!subtitle?.path||syncChecked.has(subtitle.path)||subtitle.from&&syncChecked.has(subtitle.from)||subtitle.label?.endsWith(SYNCED))return;
  const requestId=playbackRequestId,video=$('#video');
  const go=()=>{
    if(requestId!==playbackRequestId||currentSubtitle!==subtitle||!syncableSubtitle()||syncChecked.has(subtitle.path))return;
    if(subtitleSyncRun){waitingSync=subtitle;return}
    if(!playbackDuration()){video.addEventListener('durationchange',go,{once:true});return}
    syncChecked.add(subtitle.path);runSubtitleSync(true);
  };
  go();
}
$('#autoSyncSubtitle').onclick=()=>runSubtitleSync();
// ffsubsync is installed in the background as the app starts, while 자동으로 맞추기 is on, so the first sync does
// not wait for it.
if(localStorage.getItem('subtitleSyncCheck')!=='false')window.lilac.prepareSubtitleSync?.().catch(()=>{});
$('#subtitleSyncCheck').checked=localStorage.getItem('subtitleSyncCheck')!=='false';
$('#subtitleSyncCheck').onchange=event=>localStorage.setItem('subtitleSyncCheck',String(event.target.checked));
// 다른 사이트 자막 트랙도 찾기 (on unless turned off): the other sites' tracks in the player, downloads and the next episode.
function otherSiteTracksOn(){try{return localStorage.getItem('otherSiteTracks')!=='false'}catch{return true}}
$('#otherSiteTracks').checked=otherSiteTracksOn();
$('#otherSiteTracks').onchange=event=>{try{localStorage.setItem('otherSiteTracks',String(event.target.checked))}catch{}crossSiteRequests.clear();koreanSiteRequests.clear()};
// 설정 > 재생 > 다음 화 미리 준비 (each on until turned off).
for(const id of ['prepareNextVideo','prepareNextSubtitle','prepareNextTranslation','prepareNextWhisper','arrowVolume']){$(`#${id}`).checked=localStorage.getItem(id)!=='false';$(`#${id}`).onchange=event=>localStorage.setItem(id,String(event.target.checked))}
async function ensureSubtitle(stream,title,episode,{skipSaved=false}={}){
  const requestId=playbackRequestId,preferred=localStorage.getItem('subtitleSource')||'reanime',key=subtitleStoreKey();
  $('#subtitleOffer').classList.add('hidden');
  let localSubtitleMissing=false;
  if(!skipSaved&&currentPlaybackContext.localSubtitlePath&&window.lilac?.findNextLocalSubtitle){
    const nextLocal=await window.lilac.findNextLocalSubtitle({basePath:currentPlaybackContext.localSubtitlePath,fromEpisode:currentPlaybackContext.localSubtitleEpisode??null,targetEpisode:episode}).catch(()=>null);
    if(requestId!==playbackRequestId)return false;
    if(nextLocal){
      currentPlaybackContext.manualSubtitle=true;
      currentPlaybackContext.localSubtitlePath=nextLocal.originalPath||currentPlaybackContext.localSubtitlePath;
      currentPlaybackContext.localSubtitleEpisode=episode;
      currentSubtitlePath=nextLocal.path;
      attachSubtitle(nextLocal.url,'사용자 자막',{path:nextLocal.path,assUrl:nextLocal.assUrl,assPath:nextLocal.assPath,fonts:nextLocal.fonts,source:'user',notice:`다음 화 자막 파일을 자동으로 연결했어요 (${nextLocal.fileName||'사용자 자막'})`});
      return true;
    }
    localSubtitleMissing=true;
  }
  const saved=key&&!skipSaved?await window.lilac.savedSubtitles(key).catch(()=>[]):[];if(requestId!==playbackRequestId)return false;
  // 애니24: the Korean subtitle is in the picture, so nothing is put over it, searched or translated (a subtitle picked by
  // hand still goes on; the next episode is not translated ahead). A raw video whose player puts the subtitle over it
  // from a file has that file, applied below as the site's own Korean subtitle (as 링크애니's).
  if(!skipSaved&&(stream?.burnedKorean||(currentPlaybackContext.episode?.provider==='ohli24'&&!stream?.subtitleUrl))){currentPlaybackContext.siteKorean=true;$('#subtitleState').textContent='영상에 한국어 자막이 들어 있어요.';return true}
  // A series the user watches in machine translation (see prefersAiSubtitle): the episode's saved translation, else one
  // made now from its best source (ready at once when it was translated ahead); the usual order when there is none.
  if(!skipSaved&&prefersAiSubtitle()){
    const translated=saved.find(entry=>entry.source==='gemini');if(translated){await applySavedSubtitle(translated);return true}
    if(await autoTranslate(()=>requestId!==playbackRequestId))return true;if(requestId!==playbackRequestId)return false;
  }
  // Same order as Android: the preferred source's saved file, the stream's own subtitle, any saved file, then online search.
  // Only a subtitle that is not Korean gets the online Korean offer; fansubs and the user's own files are final.
  const offerAfter=(source,korean)=>{if(!korean&&!['kairan','csora','anissia','user','gemini'].includes(source))offerKoreanSubtitle(title,episode,requestId,currentSubtitle)};
  // Re:ANIME and Miruro: like Android only a Korean track is applied by itself; any other language is left for the user
  // to pick from the track list while the Korean search runs.
  const reanime=currentPlaybackContext.episode?.provider==='reanime',koreanUrl=url=>/(?:^|[^a-z])(?:kor|korean|ko)(?:[^a-z]|$)|한국/i.test(decodeURIComponent(String(url||'')));
  // A downloaded episode's subtitle was picked for it when it was saved (a fansub, or the track the user chose).
  const fromDownload=Boolean(stream?.downloaded),fansub=fromDownload&&/Kairan|Csora|Anissia/.test(stream.subtitleLabel||'');
  const track=(stream?.subtitleTracks||[]).find(isKoreanTrack),linkaniKorean=['linkani','ohli24'].includes(currentPlaybackContext.episode?.provider)&&Boolean(stream?.subtitleUrl),streamKorean=Boolean(track)||currentPlaybackContext.resolveKind==='linkkf'||linkaniKorean||(reanime&&koreanUrl(stream?.subtitleUrl))||fromDownload;
  // The site's own Korean subtitle (a Korean track, Linkkf's): the next episode most likely has one too, so it is not
  // translated ahead unless the user asks for a translation (see prepareNextEpisode).
  currentPlaybackContext.siteKorean=Boolean(track)||currentPlaybackContext.resolveKind==='linkkf'||linkaniKorean||(reanime&&koreanUrl(stream?.subtitleUrl));
  // A machine translation stands for the Re:Anime / Jimaku subtitle it was made from when it was the last one put on
  // (one made in the background beside a Korean subtitle sits at the end of the list and does not take its place).
  const savedPreferred=(['reanime','jimaku'].includes(preferred)&&saved[0]?.source==='gemini'&&saved[0])||saved.find(entry=>entry.source===preferred);if(savedPreferred){await applySavedSubtitle(savedPreferred);offerAfter(savedPreferred.source,savedPreferred.source!=='jimaku');return true}
  if(stream?.subtitleUrl&&(!reanime||streamKorean)){if(!fromDownload&&(track||stream.subtitleTrack))currentPlaybackContext.selectedSubtitleTrack=track?.url||stream.subtitleTrack;renderSubtitleTracks();const source=track?'reanime':currentPlaybackContext.resolveKind==='linkkf'?'linkkf':reanime?'reanime':'provider';if(!track)currentPlaybackContext.streamSubtitle={src:stream.subtitleUrl,label:stream.subtitleLabel||'제공 자막',options:{path:stream.subtitlePath||null,assUrl:stream.subtitleAss?.url||null,assPath:stream.subtitleAss?.path||null,fonts:stream.subtitleAss?.fonts||[],source:stream.subtitlePath?source:null}};attachSubtitle(stream.subtitleUrl,track&&!fromDownload?`${trackSourceLabel()} ${track.label} 자막`:stream.subtitleLabel||(fromDownload?'다운로드 자막':'제공 자막'),{path:stream.subtitlePath||null,assUrl:stream.subtitleAss?.url||null,assPath:stream.subtitleAss?.path||null,fonts:stream.subtitleAss?.fonts||[],source:stream.subtitlePath?source:null});
    if(!fansub)offerAfter(source,streamKorean);
    return true}
  if(saved[0]){await applySavedSubtitle(saved[0]);offerAfter(saved[0].source,!['provider','jimaku'].includes(saved[0].source));return true}
  // The search gives way to whatever the user picks meanwhile (a track, a Jimaku file, a saved or own subtitle).
  const before=currentSubtitle,superseded=()=>requestId!==playbackRequestId||Boolean(currentPlaybackContext.selectedSubtitleTrack)||currentSubtitle!==before;
  // Another site's Korean track of this very episode (RE:Anime's, Miruro's, else 애니24's, 링크애니's or Linkkf's file, found
  // by its AniList entry) comes before the
  // blogs, whose posts are matched by title. It is timed for that site's video: put on, it is synced to this one's audio
  // like any subtitle (checkSubtitleSync). Waited for 16 s at most (the Korean sites' files take
  // longer: their pages are read when RE:Anime and Miruro have no Korean track); the blogs are searched meanwhile all the same.
  // The other site's Korean track and the blogs' Korean subtitle are asked at once, and whatever Korean one is there
  // after a short wait (2.5 s) goes on, the other site's first. A work whose Korean subtitle came last time from a slow
  // site (애니24, 링크애니, Linkkf: their pages are read) waits for it 16 s, as before. The cloud translation costs a
  // request, so it waits until both have answered (16 s at most); the local AI and Whisper start at once. A Korean
  // subtitle coming after that takes the place of the translation, the Whisper subtitle or none (upgradeToLateKorean).
  const korean=koreanSearchFor(title,episode);
  $('#subtitleState').textContent='다른 사이트·블로그에서 한국어 자막을 찾는 중...';
  let pick=await korean.wait(KOREAN_SLOW_SITES.includes(koreanSourceOf())?16000:2500);if(superseded())return false;
  if(!pick&&!korean.settled()&&!prefersAiSubtitle()&&autoTranslateProvider()==='cloud'){$('#subtitleState').textContent='한국어 자막을 조금 더 찾아본 뒤 번역해요...';pick=await korean.wait(16000-korean.elapsed());if(superseded())return false}
  if(pick&&await applyKoreanPick(pick))return true;if(superseded())return false;
  if(!korean.settled())upgradeToLateKorean(korean,requestId);
  if(await autoTranslate(superseded))return true;
  // Nothing to show or translate: Whisper makes one from the speech (설정 > Whisper AI 자막 > 자동으로 만들기).
  if(!superseded()&&typeof whisperWhenNoSubtitle==='function'&&await whisperWhenNoSubtitle())return true;
  if(superseded())return false;const needsTmdb=currentPlaybackContext.episode?.provider==='reanime'&&!(await window.lilac.tmdbKey().catch(()=>({})))?.key;if(superseded())return false;if(localSubtitleMissing){$('#subtitleState').textContent='같은 폴더에서 이 회차의 자막 파일을 찾지 못했어요. 내 자막 파일을 직접 열 수 있어요.';toast('같은 폴더에서 다음 화 자막 파일을 찾지 못했어요.');return false}$('#subtitleState').textContent=needsTmdb?'Kairan/Csora 자막을 찾지 못했습니다. 설정 > 한국어 제목 검색에서 TMDB API 키를 넣으면 더 많은 작품을 찾을 수 있어요.':trackProvider()&&currentPlaybackContext.subtitleTracks?.some(isKoreanTrack)?`${trackSourceLabel()} 트랙에 한국어 자막이 있어요. 플레이어 설정 > 자막에서 고를 수 있어요.`:trackProvider()&&currentPlaybackContext.subtitleTracks?.length?`한국어 자막이 없습니다. 아래 ${trackSourceLabel()} 트랙에서 다른 언어를 고르거나 내 자막 파일을 열 수 있어요.`:'자동으로 찾은 자막이 없습니다. 내 자막 파일을 열 수 있어요.';return false;
}
// The Korean subtitle the other sites and the blogs give an episode, asked at once (see ensureSubtitle): what is there
// now (the other site's track first), whether both have answered, and a wait for it. The other sites' tracks are all in
// once their promise settles (the Korean sites' files are awaited in it while there is no Korean track).
const KOREAN_SLOW_SITES=['ohli24','linkani','linkkf'];
function koreanSearchFor(title,episode){
  const context=currentPlaybackContext,started=Date.now();let blog=null,blogDone=false,tracksDone=!context.tracksPromise;
  const blogs=Promise.resolve(onlineSubtitleFor(title,episode,subtitleSearchAnime())).catch(()=>null).then(found=>{blog=found||null;blogDone=true});
  const tracks=Promise.resolve(context.tracksPromise).catch(()=>{}).then(()=>{tracksDone=true});
  const track=()=>(context.subtitleTracks||[]).find(item=>item.crossSite&&isKoreanTrack(item));
  const now=()=>{const found=track();return found?{track:found}:blog?{blog}:null};
  const settled=()=>blogDone&&tracksDone;
  // The wait ends on the other site's Korean track, or the blogs' once the other sites have answered (theirs comes first).
  const best=()=>Boolean(track())||Boolean(blog&&tracksDone)||settled();
  return {now,settled,elapsed:()=>Date.now()-started,
    async wait(ms){
      if(best()||ms<=0)return now();
      let timer;const timeout=new Promise(resolve=>{timer=setTimeout(resolve,ms)});let late=false;timeout.then(()=>{late=true});
      try{while(!best()&&!late)await Promise.race([...(blogDone?[]:[blogs]),...(tracksDone?[]:[tracks]),timeout])}
      finally{clearTimeout(timer)}
      return now();
    }};
}
// Which Korean source the series had last time (a site's origin, or 'blog'): a slow site's file is waited for longer.
function koreanSources(){try{return JSON.parse(localStorage.getItem('koreanSubtitleSource')||'{}')||{}}catch{return {}}}
function koreanSourceOf(){try{return koreanSources()[seriesKey()]||''}catch{return ''}}
function rememberKoreanSource(source){try{const key=seriesKey();if(!key||!source)return;const all=koreanSources();all[key]=source;localStorage.setItem('koreanSubtitleSource',JSON.stringify(all))}catch{}}
async function applyKoreanPick(pick){
  if(pick.track){
    if(!await selectSubtitleTrack(pick.track,{auto:true,notice:`${trackLabel(pick.track)}의 같은 회차 한국어 자막이에요. 이 영상에 싱크를 맞춰요.`}))return false;
    currentPlaybackContext.siteKorean=true;rememberKoreanSource(pick.track.origin);return true;
  }
  attachOnlineSubtitle(pick.blog);rememberKoreanSource('blog');return true;
}
// What a Korean subtitle found late may replace: none, a machine translation, a Whisper subtitle, a Japanese or English
// file or track. Not one the user picked (a chip, a track, a file, the offer) or a series watched in machine translation.
function lateKoreanReplaces(){
  const context=currentPlaybackContext,subtitle=currentSubtitle;
  if(context.manualSubtitle||context.pressedSource||prefersAiSubtitle())return false;
  if(!subtitle)return true;
  if(['gemini','whisper','jimaku'].includes(subtitle.source))return true;
  if(subtitle.source!=='reanime')return false;
  const track=(context.subtitleTracks||[]).find(item=>item.url===context.selectedSubtitleTrack);return Boolean(track)&&!isKoreanTrack(track);
}
// The Korean subtitle came after the episode's subtitle went on: it takes its place (the translation or Whisper run
// stops), told in the box under the player with 되돌리기.
async function upgradeToLateKorean(korean,requestId){
  const pick=await korean.wait(180000);
  if(!pick||requestId!==playbackRequestId||!lateKoreanReplaces())return;
  const before=currentSubtitle,beforeTrack=currentPlaybackContext.selectedSubtitleTrack;
  translationRun++;if(translating?.requestId===playbackRequestId)window.lilac.cancelTranslation(translating.run).catch(()=>{});
  if(typeof whisperRunning==='function'&&whisperRunning()){whisperRun.yielded=true;window.lilac.whisperCancel()}
  if(!await applyKoreanPick(pick)||requestId!==playbackRequestId)return;
  const after=currentSubtitle,name=pick.track?`${trackLabel(pick.track)} ${pick.track.label}`:communityLabel(pick.blog.source,pick.blog.result).replace(/ 자막$/,'');
  showSyncDone(`한국어 자막(${name})을 찾아서 바꿨어요.`,()=>{
    if(requestId!==playbackRequestId||currentSubtitle!==after)return false;
    currentPlaybackContext.manualSubtitle=true;currentPlaybackContext.selectedSubtitleTrack=beforeTrack;
    if(before){currentSubtitlePath=before.path;attachSubtitle(before.src,before.label,{...before,saved:true,notice:'원래 자막으로 되돌렸어요.'})}else clearSubtitle();
    renderSubtitleSheet();return true;
  },{duration:20000,showDismiss:true});
}
// No Korean subtitle anywhere (no Korean track, nothing from Kairan / Csora / Anissia): the best source is put on and
// translated (it plays until the translation is in).
// manual: asked for by the user (the Re:Anime / Miruro chip), like pressing 번역.
// provider: the side to use (the AI 번역 chip, also with 자막 자동 번역 off).
async function autoTranslate(superseded,manual=false,provider=null){
  translationSettings=await window.lilac.geminiSettings().catch(()=>translationSettings);provider||=autoTranslateProvider();
  const anime=subtitleSearchAnime();
  if(superseded()||!provider)return false;
  $('#subtitleState').textContent=prefersAiSubtitle()?'번역할 자막을 찾는 중...':'한국어 자막이 없어 번역할 자막을 찾는 중...';
  const requestId=playbackRequestId;
  // The tracks still loading (another site's, a downloaded episode's) are waited for after Jimaku, so they can be the source.
  const context=currentPlaybackContext,laterTracks=context.tracksPromise?Promise.resolve(context.tracksPromise).catch(()=>{}).then(()=>context.subtitleTracks||[]):null;
  const picked=await LilacSubtitleSource.resolve({tracks:context.subtitleTracks||[],laterTracks,current:()=>requestId===playbackRequestId,
    getJimaku:()=>superseded()?[]:anime?loadJimakuList():[],
    readTrack:async track=>{if(superseded())return null;return await selectSubtitleTrack(track,{auto:true,notice:`${track.label} 자막을 먼저 띄웠어요. 번역되는 대로 한국어로 바뀌어요.`})?{track}:null},
    readJimaku:async file=>{if(superseded())return null;return await applyJimaku(file,manual,provider)?{jimaku:file}:null}
  });
  if(!picked||requestId!==playbackRequestId)return false;
  if(picked.source==='track')await translateSubtitleTrack(provider,manual);
  return true;
}
function communityLabel(source,result={}){return source==='anissia'?`Anissia${result.maker?` · ${result.maker}`:''} 자막`:`${source==='kairan'?'Kairan':'Csora'} 자막`}
function subtitleSearchAnime(){const anime=currentPlaybackContext.anime;return anime?{provider:anime.provider,id:anime.id,title:anime.title||anime.title_english||'',anilistId:anime.anilistId||null,malId:anime.malId||null}:null}
function syncAssEffectsUI(){$('#assEffectsSheet').checked=assEffectsEnabled()}
function syncSubtitleFontUI(){const choice=localStorage.getItem('subtitleFont')||'기본체',file=localStorage.getItem('subtitleFontPath')||'';$$('#fontChoices button').forEach(button=>button.classList.toggle('selected',!file&&button.dataset.value===choice));$('#subtitleFontFile').textContent=file?`사용자 폰트: ${file.split(/[\\/]/).pop()}`:'폰트 파일을 지정하면 선택한 폰트 대신 사용합니다.';$('#resetSubtitleFont').classList.toggle('hidden',!file)}
async function subtitleFontChanged(){subtitleFontPromise=null;syncSubtitleFontUI();await applyCueStyle();if(currentSubtitle?.assUrl)renderAssSubtitle()}
function isKoreanTrack(track){return /kor|korean|한국/i.test(`${track.language} ${track.label}`)||/^ko(?:[-_]|$)/i.test(track.language||"")||/_kor_/i.test(track.url)}
// Re:ANIME/FlixCloud and Miruro expose every subtitle language; Android v0.3.9 lets the user pick one. The "reanime"
// subtitle source stands for the playing source's tracks.
// Every site's episode also gets the other sites' tracks of the same episode (RE:Anime's, Miruro's), found by its
// AniList entry (crossSite, with their origin; see loadMissingSubtitleTracks): all of them where the site has none,
// only a Korean one beside a site's own. The chip and list show while they load or when found.
const TRACK_PROVIDERS=['reanime','miruro'],ORIGIN_LABEL={reanime:'Re:Anime',miruro:'Miruro',ohli24:'애니24',linkani:'링크애니',linkkf:'Linkkf'};
function trackProvider(){const context=currentPlaybackContext,provider=context.episode?.provider;if(TRACK_PROVIDERS.includes(provider))return provider;return context.subtitleTracks?.length||context.tracksLoading?'reanime':null}
// The sites the listed tracks come from ("Re:Anime", "Re:Anime·Miruro"): the playing site's first.
function trackSourceLabel(){
  const context=currentPlaybackContext,provider=context.episode?.provider,tracks=context.subtitleTracks||[],own=TRACK_PROVIDERS.includes(provider)?provider:null;
  const origins=[...new Set([...(own&&(!tracks.length||tracks.some(track=>!track.crossSite))?[own]:[]),...tracks.filter(track=>track.crossSite).map(track=>track.origin)])].filter(origin=>ORIGIN_LABEL[origin]);
  return origins.map(origin=>ORIGIN_LABEL[origin]).join('·')||'Re:Anime';
}
// The site a track is named after ("Miruro Korean 자막"): its own origin, else the playing site's.
function trackLabel(track){return ORIGIN_LABEL[track?.origin]||ORIGIN_LABEL[currentPlaybackContext.episode?.provider]||'Re:Anime'}
// The best track to translate from: Japanese, else the English dialogue (see LilacSubtitleSource.track).
function translationSourceTrack(){const tracks=currentPlaybackContext.subtitleTracks||[];return LilacSubtitleSource.track(tracks,'ja')||LilacSubtitleSource.track(tracks,'en')}
function renderSubtitleTracks(){
  const box=$('#subtitleTracks'),list=$('#subtitleTrackList'),tracks=currentPlaybackContext.subtitleTracks||[],hasTracks=Boolean(trackProvider());
  $('#subtitleTracks .sheet-tracks-head b').textContent=`${trackSourceLabel()} 자막 트랙`;$$('[data-source="reanime"]').forEach(button=>(button.querySelector('b')||button).textContent=trackSourceLabel());
  // Only the sources this episode can use: the site's own subtitle (Linkkf) or tracks (Re:Anime / Miruro) when it has them.
  $('#psSubtitleSources [data-source="linkkf"]').classList.toggle('hidden',currentPlaybackContext.resolveKind!=='linkkf');$('#psSubtitleSources [data-source="reanime"]').classList.toggle('hidden',!trackProvider());
  box.classList.toggle('hidden',!hasTracks||openSheet()!=='reanime');if(!hasTracks){list.replaceChildren();return}
  $('#subtitleTrackState').textContent=tracks.length?`${tracks.length}개 트랙${tracks.some(track=>track.crossSite)?' · 다른 사이트 트랙은 이 영상에 싱크를 맞춰 씁니다':''}`:currentPlaybackContext.resolving||currentPlaybackContext.tracksLoading?'현재 회차의 자막 트랙을 불러오는 중…':'자막 트랙을 불러오지 못했습니다.';$('#reloadSubtitleTracks').classList.toggle('hidden',Boolean(tracks.length||currentPlaybackContext.resolving||currentPlaybackContext.tracksLoading));
  // Korean, English and Japanese first; a label like "Chinese (Chinese (Han, Simplified) - Full Subtitles)" shows the
  // language on top and the rest small underneath.
  const rank=track=>isKoreanTrack(track)?0:/english|^en(?:[-_]|$)/i.test(`${track.label} ${track.language||''}`)?1:/japanese|^ja(?:[-_]|$)/i.test(`${track.label} ${track.language||''}`)?2:3;
  list.replaceChildren(...tracks.map((track,index)=>({track,index})).sort((a,b)=>rank(a.track)-rank(b.track)||a.index-b.index).map(({track})=>{const button=document.createElement('button'),selected=currentPlaybackContext.selectedSubtitleTrack===track.url;button.type='button';button.className=`track-option${selected?' selected':''}`;button.setAttribute('aria-pressed',String(selected));button.title=track.label;
    const parts=String(track.label||'').match(/^(.*?)\s*\((.*)\)$/),name=parts?.[1]||track.label,detail=parts?parts[2].replace(name,'').replace(/^[\s-]+/,'').trim():'';
    button.innerHTML=`<span><b>${escapeHtml(name)}</b>${detail?`<em>${escapeHtml(detail)}</em>`:''}</span><small>${track.crossSite?`${escapeHtml(trackLabel(track))} · `:''}${escapeHtml(String(track.format||'vtt').toUpperCase())}${track.translatedUrl?' · 번역됨':''}</small>`;button.onclick=()=>selectSubtitleTrack(track);return button}));
}
// The other sites' tracks of an episode (see cross-site-tracks.cjs), asked once per episode: started as the episode is
// opened (resolveIntoPlayer), so its Korean track can choose Animenosub's and Miruro's clean video, and taken up by
// loadMissingSubtitleTracks once it plays.
const crossSiteRequests=new Map();
const TRACK_ANIME_FIELDS=['provider','id','title','title_english','title_japanese','year','aired','anilistId','malId','type'];
function plainAnime(anime={}){return Object.fromEntries(TRACK_ANIME_FIELDS.filter(key=>anime?.[key]!=null&&typeof anime[key]!=='object').map(key=>[key,anime[key]]))}
// One request per episode, kept 10 minutes (crossSiteRequests: RE:Anime's and Miruro's; koreanSiteRequests: the Korean
// sites' files, which come slower).
const koreanSiteRequests=new Map();
function rememberedRequest(map,episode,ask){
  const key=episodeRef(episode),known=map.get(key);if(known&&Date.now()-known.at<10*60*1000)return known.promise;
  const promise=ask();map.set(key,{at:Date.now(),promise});if(map.size>20)map.delete(map.keys().next().value);
  return promise;
}
function crossSiteTracksFor(episode,anime){
  if(!episode||episode.special||episode.dub||!otherSiteTracksOn())return Promise.resolve({tracks:[]});
  return rememberedRequest(crossSiteRequests,episode,()=>window.lilac.crossSiteSubtitleTracks(JSON.parse(JSON.stringify(episode)),plainAnime(anime||{})).catch(()=>({tracks:[]})));
}
// 애니24's, 링크애니's and Linkkf's Korean files of the episode (never the playing site's), as tracks.
function koreanSiteTracksFor(episode,anime){
  if(!episode||episode.special||episode.dub||!otherSiteTracksOn())return Promise.resolve([]);
  return rememberedRequest(koreanSiteRequests,episode,()=>window.lilac.koreanSiteSubtitleTracks(JSON.parse(JSON.stringify(episode)),plainAnime(anime||{})).then(list=>list||[],()=>[]));
}
// The tracks the stream did not bring: a downloaded Re:ANIME episode's own (it plays from disk), RE:Anime's and Miruro's
// (all of them when there are no others, else only a Korean one, and none when a Korean track is there already), and
// always the Korean sites' files. Those are waited for only while there is no Korean track (one of them may be the
// subtitle put on); otherwise they join the list when they come.
// context.tracksPromise is what a translation and the Korean track step wait for (see autoTranslate, ensureSubtitle).
async function loadMissingSubtitleTracks(){
  const context=currentPlaybackContext,episode=context.episode;if(!episode||context.tracksLoading)return;
  const requestId=playbackRequestId,current=()=>requestId===playbackRequestId;context.tracksLoading=true;renderSubtitleTracks();
  const koreanSites=koreanSiteTracksFor(episode,context.anime);
  const addKoreanSites=found=>{if(!current())return;const list=context.subtitleTracks||[],fresh=(found||[]).filter(track=>!list.some(item=>item.url===track.url));if(fresh.length){context.subtitleTracks=[...list,...fresh];renderSubtitleTracks()}};
  context.tracksPromise=(async()=>{
    try{
      if(episode.provider==='reanime'&&!context.subtitleTracks?.length){const result=await window.lilac.providerSubtitleTracks(JSON.parse(JSON.stringify(episode))).catch(()=>null);if(!current())return;if(result?.tracks?.length){context.subtitleTracks=result.tracks;context.subtitleReferer=result.referer||context.subtitleReferer}}
      if(!(context.subtitleTracks||[]).some(isKoreanTrack)){
        const found=(await crossSiteTracksFor(episode,context.anime))?.tracks||[];if(!current())return;
        const own=context.subtitleTracks||[];if(found.length)context.subtitleTracks=own.length?[...own,...found.filter(isKoreanTrack)]:found;
      }
      if((context.subtitleTracks||[]).some(isKoreanTrack))koreanSites.then(addKoreanSites);else addKoreanSites(await koreanSites);
    }catch{}
    finally{if(current()){context.tracksLoading=false;renderSubtitleTracks()}}
  })();
  return context.tracksPromise;
}
// Korean translation (the translation API or the local AI, 설정 > 자막 자동 번역) of the selected Re:Anime / Miruro track or the picked
// Jimaku file. Tracks saved with a download carry their translation, which is applied as is (also offline).
// Each place has an API and a local AI button; a picked Jimaku file is translated by itself as set in 설정. When the
// one asked for is not set up or stops (no key, the API's allowance used up, no model), the other one
// takes over if it is set up.
let translationSettings=null;
const translationReady=provider=>provider==='local'?(translationSettings?.localModels||[]).some(model=>model.id===translationSettings.localModel&&model.installed):provider==='cloud'?Boolean(translationSettings?.cloudReady):Boolean(autoProvider());
const autoProvider=()=>translationReady('cloud')?'cloud':translationReady('local')?'local':null;
// The side for the translations made by themselves (설정 > 자막 자동 번역 on): the one that translated the series last
// (see seriesPick), else 설정's choice, or the other side when only that one is set up (번역 API picked with no key but a
// local model on disk): no "could not use" note on every episode, and the translation is looked up where it was made
// (the next episode translated ahead).
const autoTranslateProvider=()=>{const wanted=translationSettings?.jimakuTranslate,other=wanted==='local'?'cloud':'local',picked=seriesPick().provider;if(!['cloud','local'].includes(wanted))return null;if(['cloud','local'].includes(picked)&&translationReady(picked))return picked;return translationReady(wanted)?wanted:translationReady(other)?other:null};
const cloudName=()=>translationSettings?.cloudName||'Gemini';
const translatedLabel=(result,name)=>`${result.engine||(String(result.model||'').startsWith('local:')?'로컬 AI':'AI')} 번역 (${name})`;
// A track's file: the copy saved with the download, else fetched.
const trackFile=track=>track.localUrl?Promise.resolve({path:track.path,url:track.localUrl,assPath:track.assUrl?track.assPath:null,assUrl:track.assUrl||null,fonts:[]}):window.lilac.remoteSubtitle(track.url,track.referer||currentPlaybackContext.subtitleReferer);
const ipcMessage=error=>String(error?.message||error).replace(/^Error invoking remote method '[^']+': (?:Error: )?/,'');
async function translateSubtitleTrack(provider='cloud',manual=false){
  const context=currentPlaybackContext,tracks=context.subtitleTracks||[],button=provider==='local'?$('#translateNowLocal'):$('#translateNow');
  const track=tracks.find(item=>item.url===context.selectedSubtitleTrack);
  if(!track){toast(tracks.length?'번역할 자막 트랙을 먼저 선택하세요.':`번역할 ${trackSourceLabel()} 자막 트랙이 없습니다.`);return}
  if(track.translatedUrl){currentSubtitlePath=track.translatedPath;attachSubtitle(track.translatedUrl,`AI 번역 (${track.label})`,{path:track.translatedPath,source:'gemini'});return}
  // The track on screen is translated from its file there (fetched again it would be saved under another name, and its
  // lines could not be shown as they are translated).
  const shown=currentSubtitle?.source==='reanime'&&currentSubtitle.path&&currentSubtitle.path===currentSubtitlePath?currentSubtitle.path:'';
  await runTranslation({file:()=>shown?Promise.resolve({path:shown}):trackFile(track),name:track.label,button,provider,manual});
}
// Translates a subtitle file (file: a function giving {path}) and applies the result; the button shows the progress
// and, pressed again, cancels the run (the lines done so far are kept: the next run goes on from them). Only the newest
// run applies its result (picking another Jimaku file while one is translated), and a button is put back by the run
// that last used it. A run for an episode no longer playing is cancelled when another episode starts.
const translationButtons=new Map(),translationEpisodes=new Map();let translationRun=0,translating=null;
const TRANSLATION_CANCELLED=/번역을 취소했습니다/;
function cancelButtonRun(button){const run=Number(button.dataset.run);if(!run||!translationButtons.has(run))return false;window.lilac.cancelTranslation(run).catch(()=>{});return true}
function cancelOtherEpisodeTranslations(){const episode=subtitleStoreKey();for(const [run,key] of translationEpisodes)if(key!==episode)window.lilac.cancelTranslation(run).catch(()=>{})}
// A translation for the episode on screen is running: its progress stays in the subtitle state line.
const translatingNow=()=>translating?.requestId===playbackRequestId;
// linesKey: a Whisper subtitle's own path, so the lines its live translation kept are taken up (see src/whisper.js).
async function runTranslation({file,name,button,provider,manual=false,fresh=false,linesKey=''}){
  translationSettings=await window.lilac.geminiSettings().catch(()=>translationSettings);
  if(!translationReady('cloud')&&!translationReady('local')){toast(provider==='local'?'설정 > 자막 자동 번역에서 로컬 AI 모델을 먼저 받아 주세요.':`설정 > 자막 자동 번역에서 ${cloudName()} API 키를 넣어 주세요.`);return}
  cancelButtonRun(button); // a run this button was showing gives way (another Jimaku file picked)
  // The API and the local AI do not translate at once: the one pressed last does, the other's run stops.
  for(const other of [$('#translateNow'),$('#translateNowLocal')])if(other!==button)cancelButtonRun(other);
  const label=button.dataset.label||(button.dataset.label=button.textContent),run=++translationRun;
  const requestId=playbackRequestId,title=currentPlaybackContext.subtitleTitle||$('#skipTitle').value.trim(),current=()=>requestId===playbackRequestId&&run===translationRun;
  translationButtons.set(run,button);translationEpisodes.set(run,subtitleStoreKey());translating={run,requestId,name};button.dataset.run=String(run);button.textContent='번역 준비 중… · 취소';$('#subtitleState').textContent=`${name} 자막을 한국어로 번역하는 중...`;renderSubtitleSheet();
  try{
    const source=await file();if(!current())return;
    if(translating?.run===run)translating.path=source.path;
    const result=await window.lilac.translateSubtitle({path:source.path,title,id:run,provider,anime:subtitleSearchAnime(),playing:$('#video').currentTime||0,fresh,only:manual&&provider==='local',anySide:!manual,linesKey});if(!current())return;
    // Its source was synced while it ran: the translation is retimed the same way.
    const fix=syncFixes.get(source.path),synced=fix?await window.lilac.retimeSubtitle({subtitlePath:result.path,...fix}).catch(()=>null):null;if(!current())return;
    if(synced)syncChecked.add(synced.path);const done=synced||result;
    currentSubtitlePath=done.path;attachSubtitle(fresh?`${done.url}?again=${Date.now()}`:done.url,`${translatedLabel(result,name)}${synced?SYNCED:''}`,{path:done.path,source:'gemini',from:source.path,fromName:name,...(synced?{notice:'번역을 마치고 맞춰 둔 자막 싱크를 적용했습니다.'}:{})});
    // A button pressed: its side goes on for the series (one made by itself that another side finished does not move it).
    if(manual)rememberSeriesPick({provider:engineSide(result)});
    // The local AI translated this episode (or the API, with 번역 API로도 다음 화 미리 번역 on): the next one is made ready
    // meanwhile by the same side (see prepareNextEpisode).
    // Pressed with a Korean subtitle there: the series goes on in machine translation.
    if(manual&&(currentPlaybackContext.koreanFound||currentPlaybackContext.siteKorean))preferAiSubtitle(true);
    if((result.engine==='로컬 AI'||translationSettings?.prepareNextCloud)&&(manual||!currentPlaybackContext.siteKorean||prefersAiSubtitle()))prepareNextEpisode(engineSide(result));
    if(result.fallbackNote)toast(`${result.fallbackNote}${result.fallbackReason?`: ${result.fallbackReason}`:'.'}`);
    if(result.failed)toast(`${result.failed}줄은 번역하지 못해 원문으로 남겼습니다.`);
  }catch(error){if(current()){if(TRANSLATION_CANCELLED.test(ipcMessage(error)))$('#subtitleState').textContent='번역을 멈췄어요. 다시 누르면 멈춘 곳부터 이어서 번역해요.';else{$('#subtitleState').textContent='자동 번역에 실패했습니다.';toast(`자동 번역 실패: ${ipcMessage(error)}`)}}}
  finally{translationButtons.delete(run);translationEpisodes.delete(run);if(translating?.run===run)translating=null;if(button.dataset.run===String(run)){delete button.dataset.run;button.textContent=label}renderSubtitleSheet()}
}
// The lines translated so far are on screen while the rest is translated (the run starts where the episode is): the
// subtitle being translated gets its cues again from its file, with those lines in Korean, and is laid out as when it
// was loaded (an ASS file drawn with its effects is shown as plain cues meanwhile, as its translation will be).
// raw: a cue's text as the translator reads it (tags off), text: the translated cue.
const plainCueText=text=>text.replace(/<[^>]*>/g,'').replace(/&nbsp;/g,' ').replace(/&lt;/g,'<').replace(/&gt;/g,'>').replace(/&amp;/g,'&').trim();
function vttCueList(text){
  const seconds=value=>value.trim().split(/\s/)[0].replace(',','.').split(':').map(Number).reduce((sum,part)=>sum*60+part,0),cues=[];
  for(const block of text.replace(/^﻿/,'').replace(/\r/g,'').split(/\n{2,}/)){const lines=block.split('\n'),at=lines.findIndex(line=>line.includes('-->'));if(at<0)continue;const [start,end]=lines[at].split('-->');const body=lines.slice(at+1).join('\n');cues.push({start:seconds(start),end:seconds(end),text:body,raw:plainCueText(body)})}
  return cues;
}
async function showTranslatedLines(items){
  const run=translating;if(!run?.path||currentSubtitle?.path!==run.path)return;
  run.lines??=new Map();for(const item of items)run.lines.set(item.raw,item.text);
  run.cues??=fetch(currentSubtitle.src).then(response=>response.text()).then(vttCueList).catch(()=>null);
  const cues=await run.cues,track=$('#video').textTracks[0];
  if(!cues?.length||!track?.cues||translating!==run||currentSubtitle?.path!==run.path)return;
  if(currentSubtitle.assRendering){currentSubtitle.assRendering=false;window.LilacAss?.destroy();setVttVisible()}
  // Only the cues whose lines came in are replaced (as libass takes one event at a time), not the whole track every batch.
  // (A blank: a bilingual file's Chinese line, left out of its translation.)
  setVttCues(track,flatVttLines(cues.map(cue=>({start:cue.start,end:cue.end,text:run.lines.get(cue.raw)??cue.text})).filter(cue=>cue.text)));
  track.lilacFlat=true;applyVttLayout();
}
// Jimaku (Android JIMAKU_USER_SELECTION_V2): the episode's Japanese subtitle files are listed for the user to pick; the
// picked one is applied, saved for the episode and, when set up, translated into Korean right away. Like the Re:Anime /
// Miruro tracks, the list is in the sheet for every episode the app knows the series of: it is loaded when the episode
// starts, once (the automatic Jimaku fallback reads the same list).
function loadJimakuList(){
  const context=currentPlaybackContext,anime=subtitleSearchAnime();
  if(!anime){renderJimaku();return Promise.resolve([])}
  if(!context.jimakuListing){
    // A server switch copies the context while the list may still be loading, so the result goes to whichever context
    // holds this listing now.
    const episode=Number($('#skipEpisode').value)||Number(context.episode?.number)||1,settle=(files,error)=>{for(const target of new Set([context,currentPlaybackContext]))if(target.jimakuListing===listing){target.jimakuFiles=files;target.jimakuError=error}if(currentPlaybackContext.jimakuListing===listing)renderJimaku();return files};
    const listing=window.lilac.jimakuList(anime,episode,seriesPick().jimaku||'').then(files=>settle(files,''),error=>settle(null,ipcMessage(error)));
    context.jimakuListing=listing;context.jimakuError='';renderJimaku();
  }
  return context.jimakuListing.then(files=>files||[]);
}
// The Jimaku chip: show the list (loading it if it failed before) and scroll it into view.
async function openJimaku(){
  const context=currentPlaybackContext;if(!subtitleSearchAnime()){toast('작품 정보가 없어 Jimaku를 찾을 수 없습니다.');return}
  if(context.jimakuError){context.jimakuListing=null;context.jimakuError=''}
  context.sheetSource='jimaku';pressSubtitleSource('jimaku');renderSubtitleSheet();$('#jimakuBox').scrollIntoView({block:'nearest'});await loadJimakuList();
}
function renderJimaku(){
  const context=currentPlaybackContext,files=context.jimakuFiles||[];
  $('#jimakuBox').classList.toggle('hidden',!subtitleSearchAnime()||openSheet()!=='jimaku');
  $('#jimakuState').textContent=!subtitleSearchAnime()?'작품 정보가 없어 찾을 수 없습니다.':context.jimakuError?context.jimakuError:!context.jimakuFiles?'Jimaku에서 찾는 중…':files.length?`${files.length}개 파일`:'이 회차의 파일이 없습니다.';
  $('#jimakuList').replaceChildren(...files.map(file=>{const button=document.createElement('button'),selected=context.jimakuFile===file.url;button.type='button';button.className=`track-option${selected?' selected':''}`;button.setAttribute('aria-pressed',String(selected));button.innerHTML=`<span>${escapeHtml(file.name)}</span><small>${escapeHtml(file.name.split('.').pop().toUpperCase())}${file.size?` · ${Math.max(1,Math.round(file.size/1024))}KB`:''}</small>`;button.onclick=()=>applyJimaku(file,true);return button}));
}
async function applyJimaku(file,manual=false,askedProvider=null){
  const context=currentPlaybackContext,requestId=playbackRequestId,episode=Number($('#skipEpisode').value)||Number(context.episode?.number)||1;$('#subtitleState').textContent='Jimaku 자막을 받는 중...';
  try{
    const result=await window.lilac.jimakuDownload(file,subtitleSearchAnime(),episode);if(requestId!==playbackRequestId)return;
    context.jimakuFile=file.url;context.jimakuSubtitle={path:result.path,name:file.name};context.selectedSubtitleTrack=null;currentSubtitlePath=result.path;if(manual){context.localSubtitlePath='';rememberSeriesPick({jimaku:file.name})}
    const provider=askedProvider||await jimakuAutoProvider();if(requestId!==playbackRequestId)return false;
    attachSubtitle(result.url,'Jimaku 자막',{path:result.path,assUrl:result.assUrl,assPath:result.assPath,fonts:result.fonts,source:'jimaku',notice:provider?JIMAKU_TRANSLATING:''});renderJimaku();renderSubtitleTracks();
    if(provider)translateJimaku(provider,manual);
    return true;
  }catch(error){if(requestId===playbackRequestId){$('#subtitleState').textContent='Jimaku 자막을 받지 못했습니다.';toast(`Jimaku: ${ipcMessage(error)}`)}}
}
const JIMAKU_TRANSLATING='일본어 자막을 먼저 띄웠어요. 번역되는 대로 한국어로 바뀌어요.';
// 설정 > 자막 자동 번역: off, the translation API or the local AI (null: off, or neither is set up).
async function jimakuAutoProvider(){
  translationSettings=await window.lilac.geminiSettings().catch(()=>translationSettings);
  const wanted=translationSettings?.jimakuTranslate;if(wanted!=='cloud'&&wanted!=='local')return null;
  const provider=autoTranslateProvider();if(provider)return provider;
  toast(`${cloudName()} API 키도 로컬 AI 모델도 없어 자동 번역을 건너뛰었습니다. 설정 > 자막 자동 번역에서 준비할 수 있어요.`);return null;
}
// A Jimaku file saved for the episode whose translation never came in (the episode was closed while it ran, the API
// was out of quota): translated again when the episode opens. A finished translation comes from the cache at once,
// and one still running is joined.
async function applySavedJimaku(entry){
  const requestId=playbackRequestId,provider=await jimakuAutoProvider();if(requestId!==playbackRequestId)return;
  currentPlaybackContext.jimakuSubtitle={path:entry.path,name:entry.label};
  currentSubtitlePath=entry.path;attachSubtitle(entry.url,entry.label,{path:entry.path,assUrl:entry.assUrl,assPath:entry.assPath,fonts:entry.fonts,source:entry.source,saved:true,notice:provider?JIMAKU_TRANSLATING:''});renderJimaku();
  if(provider)translateJimaku(provider);
}
// Prepare the next episode using site Japanese, Jimaku, then site English. The main process
// checks for Korean subtitles before translating. Manual translation remains available.
// Only while 다음 화 미리 준비 > AI 번역 is on; with 자막과 싱크 on, the translation is synced too.
function prepareNextEpisode(provider){
  if(!playerFlag('prepareNextTranslation'))return;
  const next=typeof siblingEpisode==='function'?siblingEpisode(1):null,anime=subtitleSearchAnime();if(!next||!anime)return;
  // The work's Japanese title and year go along, for the other sites' tracks of the next episode (see crossSiteTracksFor).
  window.lilac.prepareEpisodeSubtitle({anime:{...plainAnime(currentPlaybackContext.anime||{}),...anime},episode:episodeNumberOf(next)||1,item:JSON.parse(JSON.stringify(next)),title:currentPlaybackContext.subtitleTitle||$('#skipTitle').value.trim(),provider,jimaku:seriesPick().jimaku||'',sync:playerFlag('prepareNextSubtitle'),otherSites:otherSiteTracksOn()}).catch(()=>{});
}
// 다음 화 미리 준비 (설정 > 재생): while an episode plays, the next one is made ready in the background, each part as
// 설정 says: its stream (영상: found now, used when the episode opens if it still answers), its Korean subtitle synced
// to it (자막과 싱크: found and kept for the episode, synced by its site track), and its machine translation when it
// has no Korean one (AI 번역). Once per next episode, as this one starts playing.
const preparedStreams=new Map();let preparedNext='';
async function prepareNext(){
  const next=typeof siblingEpisode==='function'?siblingEpisode(1):null,context=currentPlaybackContext,requestId=playbackRequestId;
  if(!next||preparedNext===episodeRef(next))return;
  const ref=episodeRef(next),anime=subtitleSearchAnime(),title=context.subtitleTitle||$('#skipTitle').value.trim(),number=episodeNumberOf(next)||1,current=()=>requestId===playbackRequestId;
  preparedNext=ref;
  const downloaded=jobByRef(ref)?.status==='completed';
  let stream=null;
  if(playerFlag('prepareNextVideo')&&!downloaded){
    try{
      const koreanSearch=['ohli24','linkani'].includes(next.provider)?Promise.resolve(null):firstFound(onlineSubtitleFor(title,number,anime).catch(()=>null),otherSiteKorean(next,context.anime));
      stream=['animenosub','miruro'].includes(next.provider)?await resolveWithVideoServer(next,koreanSearch,context.anime,[],episode=>window.lilac.prepareEpisodeStream(episode))
        :await window.lilac.prepareEpisodeStream(context.resolveKind==='linkkf'?{...next,resolveKind:'linkkf'}:next);
      // Its first segments are fetched ahead from where it will start: its saved progress, as the player resumes it.
      const saved=Number(state.history.find(x=>x.key===`${next.provider||context.resolveKind||'linkkf'}:${next.url||next.token||next.id||next.number}`)?.progress)||0;
      if(stream?.url){preparedStreams.set(ref,stream);window.lilac.streamWarm(stream.url,saved>0&&saved<95?saved/100:0).catch(()=>{});}
    }catch{stream=null}
    if(!current())return;
  }
  if(downloaded||['ohli24','linkani'].includes(next.provider))return;
  const found=playerFlag('prepareNextSubtitle')?await onlineSubtitleFor(title,number,anime).catch(()=>null):null;if(!current())return;
  if(found&&stream?.subtitleTracks?.length)window.lilac.syncPreparedSubtitle({item:JSON.parse(JSON.stringify(next)),file:found.result.path,assPath:found.result.assPath||null,fonts:found.result.fonts||[],label:communityLabel(found.source,found.result),source:found.source,tracks:stream.subtitleTracks,referer:stream.referer||''}).catch(()=>{});
  if(!found&&!context.siteKorean)prepareNextEpisode(seriesPick().provider||'');
}
function translateJimaku(provider='cloud',manual=false){const subtitle=currentPlaybackContext.jimakuSubtitle;if(subtitle)runTranslation({file:async()=>subtitle,name:'Jimaku',button:provider==='local'?$('#translateNowLocal'):$('#translateNow'),provider,manual})}
// The one 번역 row translates the subtitle on screen: the picked Jimaku file, or the picked track.
const translateShown=provider=>{const kind=translatableSubtitle(),button=provider==='local'?$('#translateNowLocal'):$('#translateNow'),again=retranslatable();if(again)return runTranslation({file:async()=>({path:again.from}),name:again.fromName||'자막',button,provider,manual:true,fresh:true});if(kind==='jimaku')return translateJimaku(provider,true);if(kind==='user'||kind==='whisper'){const path=currentSubtitle.path;return runTranslation({file:async()=>({path}),name:kind==='whisper'?'Whisper':'내 자막',button,provider,manual:true,linesKey:kind==='whisper'?path:''})}return translateSubtitleTrack(provider,true)};
$('#translateNow').onclick=event=>cancelButtonRun(event.currentTarget)||translateShown('cloud');$('#translateNowLocal').onclick=event=>cancelButtonRun(event.currentTarget)||translateShown('local');
// A jump while the subtitle on screen is translated: its run translates from there next.
$('#video').addEventListener('seeked',()=>{if(translating?.path&&translatingNow())window.lilac.jumpTranslation(translating.run,$('#video').currentTime||0).catch(()=>{})});
window.lilac.onTranslateProgress(({id,done,total,status,lines})=>{
  if(lines){if(translating?.run===id&&translatingNow())showTranslatedLines(lines);return}
  const button=translationButtons.get(id),percent=`${Math.round(done/Math.max(1,total)*100)}%`;if(button&&button.dataset.run===String(id))button.textContent=`${status||`번역 중… ${percent}`} · 취소`;
  if(translating?.run===id&&translatingNow())$('#subtitleState').textContent=status?`${status}…`:`${translating.name} 자막을 한국어로 번역하는 중… ${percent}`;
});
// auto: put on by 자막 자동 번역 (to be translated), so the source the user prefers stays as it was.
async function selectSubtitleTrack(track,{auto=false,notice=''}={}){
  const requestId=playbackRequestId;$('#subtitleState').textContent=`${track.label} 자막을 불러오는 중...`;
  try{const file=await trackFile(track);if(requestId!==playbackRequestId)return false;if(!auto){currentPlaybackContext.manualSubtitle=true;currentPlaybackContext.localSubtitlePath=''}if(!auto&&isKoreanTrack(track))preferAiSubtitle(false);currentPlaybackContext.selectedSubtitleTrack=track.url;currentSubtitlePath=file.path;if(!auto){localStorage.setItem('subtitleSource','reanime');$('#subtitleSource').value='reanime';syncSettingChoices()}renderSubtitleTracks();attachSubtitle(file.url,`${trackLabel(track)} ${track.label} 자막`,{path:file.path,assUrl:file.assUrl,assPath:file.assPath,fonts:file.fonts,source:'reanime',notice});return true}
  catch(e){$('#subtitleState').textContent='자막을 불러오지 못했습니다.';toast(`자막을 불러오지 못했습니다: ${e.message}`);return false}
}
function formatTime(value){if(!Number.isFinite(value))return '00:00';const seconds=Math.max(0,Math.floor(value)),h=Math.floor(seconds/3600),m=Math.floor(seconds%3600/60),s=seconds%60;return h?`${h}:${String(m).padStart(2,'0')}:${String(s).padStart(2,'0')}`:`${String(m).padStart(2,'0')}:${String(s).padStart(2,'0')}`}
function syncVolumeUI(){const video=$('#video'),control=$('.volume-control'),slider=$('#playerVolume'),muted=video.muted||video.volume===0;control.classList.toggle('muted',muted);slider.value=String(Math.round(video.volume*100));$('#mutePlayer').setAttribute('aria-label',muted?'음소거 해제':'음소거')}
function playbackDuration(){const video=$('#video');if(Number.isFinite(video.duration)&&video.duration>0)return video.duration;const details=hlsPlayer?.latestLevelDetails||hlsPlayer?.levels?.[hlsPlayer.currentLevel]?.details||hlsPlayer?.levels?.find(level=>level.details)?.details,duration=Number(details?.totalduration);return Number.isFinite(duration)&&duration>0?duration:0}
function applyPendingResume(){if(pendingResumeSeconds===null&&!pendingResumeProgress)return false;const video=$('#video'),duration=playbackDuration();if(!duration)return false;const target=pendingResumeSeconds??duration*pendingResumeProgress/100;if(Number.isFinite(target)&&target>=0){video.currentTime=Math.min(target,Math.max(0,duration-.5));pendingResumeProgress=0;pendingResumeSeconds=null;return true}return false}
function showPlayerControls(){const player=$('#immersivePlayer'),settingsOpen=()=>typeof playerSettingsOpen==='function'&&playerSettingsOpen();if(typeof playerLocked!=='undefined'&&playerLocked)return;player.classList.add('controls-visible');clearTimeout(controlsTimer);
  // The bar stays while the pointer rests on it: the seek bar preview (its picture comes a moment later) would go with it.
  const hide=()=>{if(settingsOpen())return;if($('.player-bottom').matches(':hover')){controlsTimer=setTimeout(hide,2000);return}player.classList.remove('controls-visible')};
  if(!$('#video').paused&&!settingsOpen())controlsTimer=setTimeout(hide,2000)}
function scheduleOpEdAnalysis(attempt=0){const duration=playbackDuration();if(!duration&&attempt<20){setTimeout(()=>scheduleOpEdAnalysis(attempt+1),500);return}loadOpEdSegments()}
// The answer is for the episode it was asked for: one that comes after another episode started (an offline analysis
// takes a while) is dropped, or its OP/ED times were skipped in the new episode.
async function loadOpEdSegments(){const title=$('#skipTitle').value.trim(),episode=Number($('#skipEpisode').value)||1,duration=playbackDuration(),analysisKey=`${currentPlaybackContext.currentUrl}:${episode}`,requestId=playbackRequestId;if(!title||!duration||opEdAnalysisKey===analysisKey)return;opEdAnalysisKey=analysisKey;$('#downloadStatus').textContent='OP/ED 구간을 확인하는 중...';try{const currentJob=currentPlaybackContext.episode?jobByRef(episodeRef(currentPlaybackContext.episode)):null,comparison=currentPlaybackContext.offline&&currentJob?downloadedSeries(currentJob).filter(item=>episodeRef(item)!==episodeRef(currentPlaybackContext.episode)):(currentPlaybackContext.comparisonEpisodes||[]);const candidates=await Promise.all(comparison.map(async candidate=>{const job=jobByRef(episodeRef(candidate));if(job?.status!=='completed')return candidate;try{const local=await window.lilac.playDownload(job.id);return {...candidate,localUrl:local.url}}catch{return candidate}}));const segments=await window.lilac.opEdSkip({title,episode,special:Boolean(currentPlaybackContext.episode?.special),duration,currentUrl:currentPlaybackContext.currentUrl,currentHeaders:currentPlaybackContext.streamHeaders||{},candidates,anilistId:currentPlaybackContext.episode?.anilistId||currentPlaybackContext.anime?.anilistId||null,malId:currentPlaybackContext.episode?.malId||currentPlaybackContext.anime?.malId||null,nativeTitle:['ohli24','linkani'].includes(currentPlaybackContext.anime?.provider)?currentPlaybackContext.anime.title_japanese||'':'',year:currentPlaybackContext.anime?.year||'',audioAnalysis:localStorage.getItem('opedAudioAnalysis')!=='false',offline:Boolean(currentPlaybackContext.offline),jobId:currentPlaybackContext.episode?jobByRef(episodeRef(currentPlaybackContext.episode))?.id||null:null});if(requestId!==playbackRequestId)return;skipSegments=segments;$('#downloadStatus').textContent=skipSegments.length?`OP/ED 구간 ${skipSegments.length}개 준비됨`:'OP/ED 구간을 찾지 못했습니다.'}catch(e){if(requestId!==playbackRequestId)return;skipSegments=[];opEdAnalysisKey=null;$('#downloadStatus').textContent=`OP/ED 분석 실패: ${e.message}`}}
// VTT/SRT/SMI look like Android's mpv text renderer: white text with a black outline and no box, 5% of the
// video height at 100%, bold by default. mpv measures the outline in pixels of a 720-line screen, so it grows
// with the picture. "VTT 원본 스타일" keeps the cue's own italics/bold/colour tags.
let cueFamily="'Malgun Gothic',sans-serif";
function vttVideoHeight(){const video=$('#video'),width=video.clientWidth,height=video.clientHeight;return video.style.objectFit==='fill'?height||720:video.videoWidth&&width&&height?Math.min(height,width*video.videoHeight/video.videoWidth):height||720}
// 자막 줄 간격 (GitHub issue #18): the line height of a two-line cue, in percent of the font size; 0 / unset: Chromium's own
// (about 160%, the wide gap reported). Set on the cue's box: Chromium leaves line-height on ::cue out.
const subtitleLineHeight=()=>{const value=Number(localStorage.getItem('subtitleLineHeight')||0);return value>=50&&value<=300?value:0};
const lineHeightLabel=value=>Number(value)?`${value}%`:'기본';
function renderCueStyle(){
  let style=$('#cueStyle');if(!style){style=document.createElement('style');style.id='cueStyle';document.head.append(style)}
  const size=Number(localStorage.getItem('subtitleSize')||100),bold=localStorage.getItem('vttBold')!=='false',keepStyle=localStorage.getItem('vttStyle')!=='false',lineHeight=subtitleLineHeight();
  const outline=Math.max(0,Number(localStorage.getItem('vttOutline')??2))*vttVideoHeight()/720;
  const fontSize=vttVideoHeight()*0.05*size/100;
  const ring=outline?[...Array(16)].map((_,i)=>{const a=i*Math.PI/8;return `${(Math.cos(a)*outline).toFixed(2)}px ${(Math.sin(a)*outline).toFixed(2)}px 0 #000`}).join(','):'none';
  style.textContent=`video::cue{font-family:${cueFamily};font-size:${fontSize}px;white-space:pre-line;font-weight:${bold?'700':'400'};color:#fff;background:transparent;text-shadow:${ring}}${lineHeight?`video::-webkit-media-text-track-display{line-height:${lineHeight/100};overflow:visible}`:''}${keepStyle?'':'video::cue(i),video::cue(b),video::cue(u),video::cue(c){font-style:normal;font-weight:inherit;text-decoration:none;color:inherit}'}`;
}
async function applyCueStyle(){let family="'Malgun Gothic',sans-serif";const font=await subtitleFontData();if(font){try{const face=new FontFace('LilacSubtitle',font.data);await face.load();[...document.fonts].filter(font=>font.family==='LilacSubtitle').forEach(font=>document.fonts.delete(font));document.fonts.add(face);family="LilacSubtitle,'Malgun Gothic',sans-serif"}catch{}}cueFamily=family;renderCueStyle()}
new ResizeObserver(()=>renderCueStyle()).observe($('#video'));$('#video').addEventListener('loadedmetadata',()=>renderCueStyle());
// Site subtitles (Re:Anime / Miruro tracks, Linkkf's own) are all "자동" in the settings; the player names them.
function settingsSubtitleSource(){const source=localStorage.getItem('subtitleSource')||'reanime';return source==='linkkf'?'reanime':source}
function syncSettingChoices(){[['titleLanguageChoices','titleLanguage'],['themeChoices','themeSelect'],['sourceChoices','contentSource'],['qualityChoices','defaultQuality'],['playerStartChoices','playerStart'],['subtitleChoices','subtitleSource'],['startViewChoices','startView']].forEach(([group,select])=>$$(`#${group} button`).forEach(button=>button.classList.toggle('selected',button.dataset.value===$(`#${select}`).value)))}
function applyTheme(value){const systemLight=matchMedia('(prefers-color-scheme: light)').matches,wantsLight=value==='light'||(value==='system'&&systemLight);document.body.classList.toggle('light',wantsLight);window.lilac?.setWindowTheme?.(wantsLight)}

// Linkkf-only home collections; the shared weekly schedule loads independently.
async function loadLinkkfHome(){
  $('#seasonTitle').textContent='최신 애니메이션';
  window.lilac.linkkfSections().then(sections=>{[['pv','#pvSection','#pvRail'],['movie','#movieSection','#movieRail'],['adult16','#adultSection','#adultRail']].forEach(([key,section,rail])=>{const items=sections?.[key]||[];$(section).classList.toggle('hidden',!items.length);if(items.length)renderCards(rail,items)})}).catch(()=>{});
}

// Android SearchScreen (Linkkf): 태그 필터 — 시즌 타입 / 장르 / 연도, one tag per group.
const filterState={format:null,genre:null,year:null,page:1,totalPages:1,loaded:false};
function renderFilterChips(tags){
  [['format',tags.formats],['genre',tags.genres],['year',(tags.years||[]).slice(0,20)]].forEach(([group,list])=>{
    const row=$(`[data-filter-group="${group}"]`);
    row.replaceChildren(...(list||[]).map(tag=>{const button=document.createElement('button');button.type='button';button.textContent=tag.name;button.dataset.id=String(tag.id);button.classList.toggle('selected',filterState[group]===tag.id);button.onclick=()=>{filterState[group]=filterState[group]===tag.id?null:tag.id;row.querySelectorAll('button').forEach(x=>x.classList.toggle('selected',Number(x.dataset.id)===filterState[group]))};return button}));
    if(!list?.length)row.innerHTML='<span class="rail-empty">태그를 불러오지 못했습니다.</span>';
  });
}
async function toggleFilterPanel(){
  const panel=$('#filterPanel'),open=panel.classList.contains('hidden');panel.classList.toggle('hidden',!open);$('#filterToggle').setAttribute('aria-expanded',String(open));
  if(open&&!filterState.loaded){$$('[data-filter-group]').forEach(row=>row.innerHTML='<span class="rail-empty">태그를 불러오는 중...</span>');try{renderFilterChips(await window.lilac.linkkfFilterTags());filterState.loaded=true}catch(e){toast(`태그를 불러오지 못했습니다: ${e.message}`)}}
}
function filterCount(){return ['format','genre','year'].filter(key=>filterState[key]!=null).length}
async function runLinkkfFilter(append=false){
  if(!filterCount()){toast('필터를 하나 이상 선택하세요.');return}
  filterState.page=append?filterState.page+1:1;switchView('search');$('#searchStatus').textContent='필터 결과를 불러오는 중...';$('#filterMore').classList.add('hidden');
  if(!append)$('#searchGrid').replaceChildren();
  try{
    const result=await window.lilac.linkkfFilter({page:filterState.page,limit:40,seasonTypeIds:filterState.format?[filterState.format]:[],genreIds:filterState.genre?[filterState.genre]:[],yearIds:filterState.year?[filterState.year]:[]});
    filterState.totalPages=result.totalPages||1;$('#searchGrid').append(...result.data.map(card));$('#searchGrid').classList.remove('loading-cards');
    $('#searchStatus').textContent=`필터 ${filterCount()}개 · ${result.total||$('#searchGrid').children.length}개 작품`;
    $('#filterMore').classList.toggle('hidden',filterState.page>=filterState.totalPages);$('#filterToggle').textContent=`태그 필터 · ${filterCount()}`;
  }catch(e){$('#searchStatus').textContent=`필터 검색 실패: ${e.message}`}
}

// Android WatchHistoryScreen: select several entries and delete them together.
const historySelection={active:false,keys:new Set()};
function historyKeyOf(item){return item.key||item.src}
function setHistorySelection(active){historySelection.active=active;if(!active)historySelection.keys.clear();$('#historySelectionBar').classList.toggle('hidden',!active);$('#selectHistory').classList.toggle('hidden',active);renderHistory()}
function updateHistorySelectionBar(){$('#historySelectedCount').textContent=`${historySelection.keys.size}개 선택`;$('#historyDeleteSelected').disabled=!historySelection.keys.size}

// 홈 lists: drawn from the lists given (a source's fresh ones, or the snapshot of its last ones).
function renderHomeRails({season=[],top=[],current=null,currentLabel,airing=null}){
  state.season=season;state.top=top;state.current=current;state.currentLabel=currentLabel;state.airing=airing;
  $('#seasonRail').closest('.content-section').classList.toggle('hidden',Boolean(state.current&&!state.current.length));renderCards('#seasonRail',(state.current||state.season).slice(0,30));
  $('#airingSection').classList.toggle('hidden',!state.airing?.length);if(state.airing?.length)renderCards('#airingRail',state.airing.slice(0,30));
  renderCards('#topRail',state.top.slice(0,20));$('#seasonTitle').textContent='이번 시즌 신작';
  const heroPool=heroSelection();if(heroPool.length)renderHero(heroPool);
}
// A source's last home lists, kept a day: the cards as listed, stories cut short (the detail page loads its own).
const HOME_SNAPSHOT_TTL=24*60*60*1000;
function readHomeSnapshot(source){try{const kept=JSON.parse(localStorage.getItem(`homeSnapshot:${source}`)||'null');return kept&&Date.now()-kept.time<HOME_SNAPSHOT_TTL&&kept.season?.length?kept:null}catch{return null}}
function saveHomeSnapshot(source,lists){
  const slim=list=>Array.isArray(list)?list.slice(0,40).map(item=>item?.synopsis?.length>400?{...item,synopsis:item.synopsis.slice(0,400)}:item):list;
  try{localStorage.setItem(`homeSnapshot:${source}`,JSON.stringify({time:Date.now(),season:slim(lists.season),top:slim(lists.top),current:slim(lists.current),currentLabel:lists.currentLabel,airing:slim(lists.airing)}))}catch{/* full storage: the lists load as before */}
}
async function init(){
  // Never restore a stale playback request on a fresh app launch.
  playbackRequestId++;playerWindowFullscreen=false;
  // Only the selected source's full catalog loads in the background.
  window.lilac.activateCatalog(state.source).then(renderCatalogIndex).catch(()=>{});
  state.downloads=await window.lilac.downloads();renderDownloads();
  state.history=state.history.filter(item=>!/^http:\/\/127\.0\.0\.1:\d+\/__flix\//i.test(item.src||''));store.set('history',state.history);
  renderContinue(); renderLibrary();
  $('#contentSource').value=state.source;$('#themeSelect').value=localStorage.getItem('theme')||'dark';$('#titleLanguage').value=titleLanguage();$('#startView').value=startView();const savedSpeed=Number(localStorage.getItem('defaultSpeed')||1),speedIndex=Math.max(0,SPEED_OPTIONS.indexOf(savedSpeed));$('#defaultSpeed').value=String(speedIndex);$('#speed').value=String(savedSpeed);$('#speedLabel').textContent=`${savedSpeed.toFixed(2)}x`;$('#defaultQuality').value=localStorage.getItem('defaultQuality')||'1080p';$('#playerStart').value=localStorage.getItem('playerStart')==='window'?'window':'fullscreen';$('#subtitleSource').value=settingsSubtitleSource();$('#subtitleSize').value=localStorage.getItem('subtitleSize')||'100';$('#subtitleLineHeight').value=String(subtitleLineHeight()||160);$('#subtitleLineHeightLabel').textContent=lineHeightLabel(subtitleLineHeight());$('#subtitleSync').value=localStorage.getItem('subtitleSync')||'0';$('#vttBold').checked=localStorage.getItem('vttBold')!=='false';$('#vttOutline').value=localStorage.getItem('vttOutline')||'2';$('#subtitlePosition').value=localStorage.getItem('subtitlePosition')||'12';$('#seekSeconds').value=localStorage.getItem('seekSeconds')||'10';if($('#vSeekSeconds'))$('#vSeekSeconds').value=String(Math.min(600,Math.max(1,Math.round(Number(localStorage.getItem('vSeekSeconds')))||30)));$('#opedAudioAnalysis').checked=localStorage.getItem('opedAudioAnalysis')!=='false';$('#subtitleSizeLabel').textContent=`${$('#subtitleSize').value}%`;$('#subtitleSyncLabel').textContent=`${$('#subtitleSync').value} ms`;$('#outlineLabel').textContent=Number($('#vttOutline').value).toFixed(1);$('#positionLabel').textContent=`${$('#subtitlePosition').value}%`;syncSettingChoices();
  // 설정 > 시작 화면: shown at once; the home lists still load behind it.
  if(startView()!=='home')switchView(startView());
  // The last lists of this source show at once (startup, a source switch) while the fresh ones load.
  const snapshot=PROVIDER_SOURCES.includes(state.source)?readHomeSnapshot(state.source):null;
  if(snapshot)renderHomeRails(snapshot);
  try {
    let season,top;
    if(state.source==='linkkf'){
      try{const linkkf=await window.lilac.linkkfHome(1,20);season=linkkf;top={data:linkkf.data.slice().reverse()};state.catalogPage=2;$('#filterBar').classList.remove('hidden');}
      catch(error){showSourceNotice(state.source);[season,top]=await Promise.all([window.lilac.season(),window.lilac.top()]);}
    }else if(PROVIDER_SOURCES.includes(state.source)){
      // The catalog's first page (most popular first) fills 인기 애니메이션 and 전체; this season's shows come separately.
      // 링크애니 and 애니24 list by update, so 인기 순위 is asked for separately (애니24: its most rated shows, see ohliPopular).
      // Asked twice: Miruro's list (several pages checked for playable episodes) did not always come the first time.
      // All four are asked for at once.
      const current=window.lilac.providerSeason(state.source).catch(()=>window.lilac.providerSeason(state.source)).catch(()=>null),airing=window.lilac.providerAiring(state.source).catch(()=>null);
      const popular=['linkani','ohli24'].includes(state.source)?window.lilac.providerCatalog(state.source,'',state.source==='ohli24'?0:1,'popular').catch(()=>null):null;
      try{season=await window.lilac.providerCatalog(state.source);top={data:season.data};const [result,onAir,ranked]=await Promise.all([current,airing,popular]);if(ranked?.data?.length)top={data:ranked.data};if(result){state.current=result.data||[];state.currentLabel=result.label}if(onAir?.data?.length)state.airing=onAir.data;saveHomeSnapshot(state.source,{season:season.data,top:top.data,current:state.current,currentLabel:state.currentLabel,airing:state.airing})}
      catch(error){showSourceNotice(state.source);if(snapshot){season={data:snapshot.season};top={data:snapshot.top}}else [season,top]=await Promise.all([window.lilac.season(),window.lilac.top()]);}
    }else [season,top]=await Promise.all([window.lilac.season(),window.lilac.top()]);
    if(state.source==='reanime'){state.catalogOffset=season.data.length;state.catalogTotal=season.total||null}else if(['animenosub','ohli24','linkani'].includes(state.source)){state.catalogOffset=season.nextOffset||2}else if(state.source==='miruro'){state.catalogOffset=season.nextOffset;state.catalogDone=Boolean(season.done)}
    renderHomeRails({season:season.data,top:top.data,current:state.current,currentLabel:state.currentLabel,airing:state.airing});if(state.source==='linkkf'&&state.season[0]?.provider==='linkkf')loadLinkkfHome();
    if(typeof catalogUpdateUI!=='undefined')catalogUpdateUI.renderHome();
    if($('.view.active')?.id==='allView')loadFullCatalog();
  } catch(e){$('#seasonRail').classList.remove('loading-cards');$('#topRail').classList.remove('loading-cards');showSourceNotice(null);}
}
// A source whose server does not answer (Linkkf's API behind Cloudflare 522 in October 2026): said above the home page
// until the app is opened again, not in a passing toast, with the source's name as the settings show it, what the list
// shows meanwhile (the work info from the anime database) and the two ways on. null: nothing loaded at all.
const sourceName=source=>$(`#contentSource option[value="${source}"]`)?.textContent||source;
function showSourceNotice(source){
  const notice=$('#sourceNotice');
  notice.querySelector('p').textContent=source?`${sourceName(source)} 서버가 응답하지 않아요 (사이트 쪽 장애일 수 있어요). 지금은 작품 정보만 보여 드려서 바로 재생되지 않을 수 있어요. 잠시 뒤 다시 시도하거나 다른 소스를 골라 보세요.`:'목록을 불러오지 못했어요. 인터넷 연결을 확인하고 다시 시도해 주세요.';
  notice.querySelector('[data-notice="source"]').classList.toggle('hidden',!source);notice.classList.remove('hidden');
}
$('#sourceNotice [data-notice="retry"]').onclick=()=>location.reload();
$('#sourceNotice [data-notice="source"]').onclick=()=>{switchView('settings');window.showSettingsPane?.('playback');requestAnimationFrame(()=>{const choices=$('#sourceChoices');choices.scrollIntoView({block:'center'});(choices.querySelector('button:not(.selected)')||choices.querySelector('button'))?.focus()})};

$$('.nav').forEach(b=>b.onclick=()=>switchView(b.dataset.view));$$('[data-goto]').forEach(b=>b.onclick=()=>switchView(b.dataset.goto));
// 홈 > "2026 가을 신작" / "방영 중" > 전체 보기: the whole list in the search view.
function showHomeList(list,label){switchView('search');if(!list?.length)return;$('#pageSearch').value='';$('#filterMore')?.classList.add('hidden');renderCards('#searchGrid',list);$('#searchStatus').textContent=`${label} ${list.length}개 · 인기순`}
$('#seeAllSeason').onclick=()=>showHomeList(state.current,'이번 시즌 신작');
$('#seeAllAiring').onclick=()=>showHomeList(state.airing,'방영 중');
$('#seeAllTop').onclick=()=>showHomeList(state.top,'인기 애니메이션');
$$('[data-library-tab]').forEach(button=>button.onclick=()=>{$$('[data-library-tab]').forEach(x=>x.classList.toggle('selected',x===button));$('#savedLibraryPanel').classList.toggle('hidden',button.dataset.libraryTab!=='saved');$('#downloadsPanel').classList.toggle('hidden',button.dataset.libraryTab!=='downloads')});
$('#openDownloadFolder').onclick=()=>window.lilac.openDownloadsFolder();
// 저장 폴더: where new episodes go; picking the folder the series folders were moved to (an external drive) finds them again.
const renderDownloadRoot=()=>window.lilac.downloadRoot().then(root=>{$('#downloadRootText').textContent=root?`저장 폴더: ${root}`:'저장 폴더를 선택해 주세요.';$('#downloadRootText').title=root||''}).catch(()=>{});
renderDownloadRoot();
$('#changeDownloadRoot').onclick=async()=>{try{const result=await window.lilac.chooseDownloadRoot();if(!result)return;renderDownloadRoot();toast(result.found?`옮긴 회차 ${result.found}개를 새 폴더에서 찾았어요.${result.missing?` ${result.missing}개는 아직 못 찾았어요.`:''}`:result.missing?`이 폴더에서 못 찾은 회차가 ${result.missing}개 있어요. 작품 폴더째 옮겼는지 확인해 주세요.`:'저장 폴더를 바꿨어요. 새로 받는 회차는 여기에 저장돼요.')}catch(error){toast(`폴더를 바꾸지 못했습니다: ${ipcMessage(error)}`)}};
// 목록 비우기: the list only; the videos stay in the folder, and episodes being downloaded stay in the list.
$('#clearDownloads').onclick=()=>{const count=state.downloads.filter(job=>!['queued','resolving','downloading'].includes(job.status)).length;if(!count){toast('비울 다운로드가 없어요.');return}$('#clearDownloadsText').textContent=`다운로드 ${count}개를 목록에서 지울까요?`;$('#clearDownloadsDialog').showModal()};
$('#clearDownloadsCancel').onclick=()=>$('#clearDownloadsDialog').close();
$('#confirmCancel').onclick=()=>$('#confirmDialog').close();$('#confirmOk').onclick=()=>$('#confirmDialog').close('ok');
$('#clearDownloadsList').onclick=async()=>{$('#clearDownloadsDialog').close();try{const count=await window.lilac.clearDownloads();toast(`다운로드 목록 ${count}개를 비웠어요. 영상 파일은 폴더에 남아 있어요.`)}catch(error){toast(`비우지 못했습니다: ${ipcMessage(error)}`)}};
window.lilac.onDownloadsChanged(downloads=>{state.downloads=downloads;renderDownloads()});
$('#globalSearch').addEventListener('keydown',e=>{if(e.key==='Enter')doSearch(e.target.value)});$('#pageSearch').addEventListener('keydown',e=>{if(e.key==='Enter')doSearch(e.target.value)});$('#searchButton').onclick=()=>doSearch($('#pageSearch').value);
applyTheme(localStorage.getItem('theme')||'dark');

$('#openVideo').onclick=async()=>{const src=await window.lilac.chooseVideo();if(src)play(src,decodeURIComponent(src.split('/').pop()))};$('#playUrl').onclick=()=>{const url=$('#streamUrl').value.trim();if(/^https?:\/\//i.test(url))play(url,'직접 스트림');else toast('올바른 https 영상 주소를 입력하세요.')};
$('#openSubtitle').onclick=async()=>{const file=await window.lilac.chooseSubtitleDetails();if(!file)return;currentPlaybackContext.manualSubtitle=true;currentPlaybackContext.localSubtitlePath=file.originalPath||'';currentPlaybackContext.localSubtitleEpisode=episodeNumberOf(currentPlaybackContext.episode);currentSubtitlePath=file.path;attachSubtitle(file.url,'사용자 자막',{path:file.path,assUrl:file.assUrl,assPath:file.assPath,fonts:file.fonts,source:'user'})};
$('#findSubtitle').onclick=async()=>{const title=$('#skipTitle').value.trim(),episode=Number($('#skipEpisode').value)||1;if(!title){toast('작품명을 확인하지 못했습니다.');return;}preferAiSubtitle(false);currentPlaybackContext.localSubtitlePath='';$('#downloadStatus').textContent='온라인 자막을 찾는 중...';currentPlaybackContext.selectedSubtitleTrack=null;renderSubtitleTracks();onlineSubtitleSearch=null;const found=await ensureSubtitle(null,title,episode,{skipSaved:true});$('#downloadStatus').textContent=found?'자막 적용 완료':'자막을 찾지 못했습니다.'};
$('#miniPlayer').onclick=()=>togglePictureInPicture();
$('#screenshotPlayer').onclick=()=>{takeScreenshot();showPlayerControls()};
$('#togglePlayer').onclick=()=>{$('#video').paused?$('#video').play():$('#video').pause()};
$('#mutePlayer').onclick=()=>{const video=$('#video'),wasMuted=video.muted||video.volume===0;if(wasMuted&&video.volume===0){video.volume=.5;localStorage.setItem('playerVolume','.5')}video.muted=!wasMuted;localStorage.setItem('playerMuted',String(video.muted));syncVolumeUI()};
$('#playerVolume').oninput=e=>{const video=$('#video');video.volume=Number(e.target.value)/100;video.muted=video.volume===0;localStorage.setItem('playerVolume',String(video.volume));localStorage.setItem('playerMuted',String(video.muted));syncVolumeUI();showPlayerControls()};
$('#video').addEventListener('volumechange',syncVolumeUI);
$('#rewindPlayer').onclick=()=>{const seconds=Number(localStorage.getItem('seekSeconds')||10);seekPlayer(Math.max(0,$('#video').currentTime-seconds))};
// The skip buttons carry no number: the time they move by (설정 > 재생) is in their tooltip.
for(const [id,way] of [['#rewindPlayer','뒤로'],['#forwardPlayer','앞으로']]){const button=$(id),label=()=>{button.title=`${Number(localStorage.getItem('seekSeconds')||10)}초 ${way}`;button.setAttribute('aria-label',button.title)};label();button.addEventListener('pointerenter',label);button.addEventListener('focus',label)}
$('#forwardPlayer').onclick=()=>{const seconds=Number(localStorage.getItem('seekSeconds')||10);seekPlayer(Math.min($('#video').duration||Infinity,$('#video').currentTime+seconds))};
$('#playerSeek').oninput=e=>{e.target.style.setProperty('--seek',`${e.target.value/10}%`);const duration=playbackDuration();if(duration)seekPlayer(duration*Number(e.target.value)/1000)};
$('#fullscreenPlayer').onclick=async()=>{try{playerWindowFullscreen=!playerWindowFullscreen;setPlayerWindowed();await window.lilac.setPlayerFullscreen(playerWindowFullscreen)}catch(e){toast(`전체 화면 오류: ${e.message}`)}};
$('#playerBack').onclick=async()=>{saveHistorySoon();playbackRequestId++;window.LilacAss?.destroy();playerWindowFullscreen=false;setPlayerWindowed();setPlayerLocked(false);openPlayerSettings(false);await window.lilac.setPlayerFullscreen(false);$('#video').pause();renderContinue();renderHistory();switchView(viewBeforePlayer);reopenDetailAfterPlayer()};
$('#subtitleEnabled').onchange=e=>{const track=$('#video').textTracks[0];setVttVisible();window.LilacAss?.setVisible(e.target.checked)};
['mousedown','touchstart'].forEach(type=>$('#immersivePlayer').addEventListener(type,event=>{if(event.target!==$('#video'))showPlayerControls()},{passive:true}));
$('#video').addEventListener('click',()=>{const player=$('#immersivePlayer');if(playerLocked){flashUnlockButton();return}if(playerSettingsOpen()){openPlayerSettings(false);return}if(player.classList.contains('controls-visible')){clearTimeout(controlsTimer);player.classList.remove('controls-visible')}else showPlayerControls()});
$('#downloadVideo').onclick=async()=>{const url=$('#streamUrl').value.trim();if(!/^https?:\/\//i.test(url)){toast('다운로드 가능한 영상 URL이 없습니다.');return;}$('#downloadStatus').textContent='저장 위치를 선택하세요.';try{const saved=await window.lilac.downloadMedia(url,`${($('#playerTitle').textContent||'episode').replace(/[<>:"/\\|?*]/g,'_')}.mp4`);$('#downloadStatus').textContent=saved?'다운로드 완료':'다운로드 취소';}catch(e){$('#downloadStatus').textContent=`다운로드 실패: ${e.message}`}};
window.lilac.onDownloadProgress(({percent,received})=>{$('#downloadStatus').textContent=percent==null?`${Math.round(received/1048576)} MB 다운로드 중`:`${percent}% 다운로드 중`});
window.lilac.onOpEdStatus(message=>{$('#downloadStatus').textContent=`OP/ED · ${message}`});
$('#loadSkip').onclick=loadOpEdSegments;
$('#skipNow').onclick=()=>{if(activeSkip){$('#video').currentTime=activeSkip.endTime;activeSkip=null;activeSkipKey=null;$('#skipNow').classList.add('hidden')}};
$('#speed').onchange=e=>$('#video').playbackRate=Number(e.target.value);$('.dialog-close').onclick=()=>$('#detailDialog').close();$('#detailDialog').addEventListener('click',e=>{if(e.target===$('#detailDialog'))$('#detailDialog').close()});
$('#contentSource').onchange=e=>{localStorage.setItem('contentSource',e.target.value);syncSettingChoices();toast('콘텐츠 소스를 바꿨어요. 목록을 다시 불러옵니다.');setTimeout(()=>location.reload(),600)};$('#titleLanguage').onchange=e=>{localStorage.setItem('titleLanguage',e.target.value);syncSettingChoices();refreshTitleElements();toast(e.target.value==='en'?'작품 제목을 영어로 표시합니다.':'작품 제목을 한국어로 표시합니다.')};$('#themeSelect').onchange=e=>{localStorage.setItem('theme',e.target.value);applyTheme(e.target.value);syncSettingChoices()};$('#defaultSpeed').oninput=e=>{const value=SPEED_OPTIONS[Number(e.target.value)]||1;localStorage.setItem('defaultSpeed',String(value));$('#speed').value=String(value);$('#speedLabel').textContent=`${value.toFixed(2)}x`};
['defaultQuality','playerStart','subtitleSource','startView'].forEach(id=>$(`#${id}`).onchange=e=>{localStorage.setItem(id,e.target.value);syncSettingChoices()});[['titleLanguageChoices','titleLanguage'],['themeChoices','themeSelect'],['sourceChoices','contentSource'],['qualityChoices','defaultQuality'],['playerStartChoices','playerStart'],['subtitleChoices','subtitleSource'],['startViewChoices','startView']].forEach(([group,select])=>$$(`#${group} button`).forEach(button=>button.onclick=()=>{const target=$(`#${select}`);target.value=button.dataset.value;target.dispatchEvent(new Event('change'))}));$('#subtitleSize').oninput=e=>{localStorage.setItem('subtitleSize',e.target.value);$('#subtitleSizeLabel').textContent=`${e.target.value}%`;applyCueStyle();window.LilacAss?.setScale(assFontScale())}
$('#subtitleLineHeight').oninput=e=>{setSubtitleSetting('subtitleLineHeight',e.target.value);renderCueStyle()};$('#resetSubtitleLineHeight').onclick=()=>{setSubtitleSetting('subtitleLineHeight',0);$('#subtitleLineHeight').value='160';renderCueStyle()};;$('#subtitleSync').onchange=e=>{if(!setSubtitleSync(e.target.value))e.target.value=localStorage.getItem('subtitleSync')||'0'};$$('[data-sync]').forEach(button=>button.onclick=()=>{const current=Number(localStorage.getItem('subtitleSync')||0),delta=Number(button.dataset.sync);setSubtitleSync(delta===0?0:current+delta)});$('#vttBold').onchange=e=>{localStorage.setItem('vttBold',String(e.target.checked));applyCueStyle()};$('#vttOutline').oninput=e=>{localStorage.setItem('vttOutline',e.target.value);applyCueStyle();$('#outlineLabel').textContent=Number(e.target.value).toFixed(1)};$('#subtitlePosition').oninput=e=>{localStorage.setItem('subtitlePosition',e.target.value);applyVttLayout();$('#positionLabel').textContent=`${e.target.value}%`};$('#seekSeconds').onchange=e=>localStorage.setItem('seekSeconds',String(Math.max(1,Number(e.target.value)||10)));if($('#vSeekSeconds'))$('#vSeekSeconds').onchange=e=>{const s=Math.min(600,Math.max(1,Math.round(Number(e.target.value))||30));e.target.value=String(s);localStorage.setItem('vSeekSeconds',String(s));if(typeof syncPlayerSettingsUI==='function')syncPlayerSettingsUI()};['clearOpEdAnalysis','clearOpEdFingerprint','clearOpEdAll'].forEach(id=>$(`#${id}`).onclick=async()=>{await window.lilac.clearOpEd();opEdAnalysisKey=null;skipSegments=[];toast('OP/ED 분석 데이터를 삭제했습니다.')});
$('#video').addEventListener('timeupdate',e=>{applyPendingResume();const v=e.currentTarget,duration=playbackDuration();$('#playerSeek').value=duration?Math.round(v.currentTime/duration*1000):0;$('#playerSeek').style.setProperty('--seek',`${$('#playerSeek').value/10}%`);$('#playerTime').textContent=`${formatTime(v.currentTime)} / ${formatTime(duration)}`;activeSkip=skipSegments.find(x=>v.currentTime>=x.startTime&&v.currentTime<x.endTime)||null;activeSkipKey=activeSkip?`${activeSkip.type}:${activeSkip.startTime}:${activeSkip.endTime}`:null;updateSkipState(v);if(activeSkip){const type=activeSkip.type.toLowerCase();$('#skipNow span').textContent=type==='recap'?'요약 스킵':type.includes('ed')?'ED 스킵':'OP 스킵'}if(!duration||!currentHistoryKey)return;const item=state.history.find(x=>(x.key||x.src)===currentHistoryKey);if(!item)return;item.progress=Math.max(0,Math.min(100,Math.round(v.currentTime/duration*100)));if(item.progress>=WATCHED_PERCENT)item.watched=true;item.updated=Date.now();if(Date.now()-(saveHistorySoon.last||0)>5000)saveHistorySoon();const card=$$('.continue-card').find(x=>x.dataset.historyKey===currentHistoryKey);if(card){card.querySelector('.history-progress i').style.width=`${item.progress}%`;card.querySelector(':scope > span').textContent=`EP.${item.episode?.number||1} · ${item.progress}%`}});
// The controls come up when playback starts or resumes from a pause (play), not when it goes on after loading the
// place a seek (←/→) jumped to.
let controlsOnPlaying=false;$('#video').addEventListener('play',()=>{controlsOnPlaying=true});
$('#video').addEventListener('playing',()=>{$('#immersivePlayer').classList.add('is-playing');$('#playerEmpty').classList.add('hidden');if(controlsOnPlaying){controlsOnPlaying=false;showPlayerControls()}prepareNext().catch(()=>{})});
// Progress is saved every few seconds while playing, and right away on pause and when leaving the player.
function saveHistorySoon(){saveHistorySoon.last=Date.now();store.set('history',state.history)}
$('#video').addEventListener('pause',()=>{saveHistorySoon();$('#immersivePlayer').classList.remove('is-playing');showPlayerControls()});
$('#video').addEventListener('waiting',()=>{$('#playerEmpty').classList.remove('hidden')});
$('#video').addEventListener('canplay',()=>{$('#playerEmpty').classList.add('hidden');applyPendingResume()});
$('#video').addEventListener('ended',()=>{const next=siblingEpisode(1);if(!next){$('#downloadStatus').textContent='마지막 회차입니다.';showPlayerControls();return}if(!playerFlag('playerAutoPlay')){$('#downloadStatus').textContent='재생이 끝났습니다.';showPlayerControls();return}playSiblingEpisode(next)});
$('#video').addEventListener('loadedmetadata',()=>{applyPendingResume();scheduleOpEdAnalysis()});
$('#video').addEventListener('durationchange',applyPendingResume);
$('#filterToggle').onclick=toggleFilterPanel;$('#filterApply').onclick=()=>{$('#filterPanel').classList.add('hidden');$('#filterToggle').setAttribute('aria-expanded','false');runLinkkfFilter()};$('#filterReset').onclick=()=>{filterState.format=filterState.genre=filterState.year=null;$$('[data-filter-group] button').forEach(x=>x.classList.remove('selected'));$('#filterToggle').textContent='태그 필터'};$('#filterMore').onclick=()=>runLinkkfFilter(true);
$('#opedAudioAnalysis').onchange=e=>localStorage.setItem('opedAudioAnalysis',String(e.target.checked));
$('#selectHistory').onclick=()=>setHistorySelection(true);$('#historyCancelSelect').onclick=()=>setHistorySelection(false);$('#historySelectAll').onclick=()=>{state.history.forEach(item=>historySelection.keys.add(historyKeyOf(item)));renderHistory()};$('#historyDeleteSelected').onclick=()=>{const count=historySelection.keys.size;if(!count)return;state.history=state.history.filter(item=>!historySelection.keys.has(historyKeyOf(item)));store.set('history',state.history);setHistorySelection(false);renderContinue();toast(`${count}개 시청 기록을 삭제했습니다.`)};
const setAssEffects=enabled=>{localStorage.setItem('assEffects',String(enabled));syncAssEffectsUI();if(currentSubtitle?.assUrl){renderAssSubtitle();$('#subtitleState').textContent=`${currentSubtitle.label} 적용됨${enabled?' · ASS 효과':''}`}};$('#assEffectsSheet').onchange=e=>setAssEffects(e.target.checked);
$$('#fontChoices button').forEach(button=>button.onclick=()=>{localStorage.setItem('subtitleFont',button.dataset.value);localStorage.removeItem('subtitleFontPath');subtitleFontChanged()});$('#chooseSubtitleFont').onclick=async()=>{const file=await window.lilac.chooseFont();if(!file)return;localStorage.setItem('subtitleFontPath',file);subtitleFontChanged();toast('자막 폰트를 적용했습니다.')};$('#resetSubtitleFont').onclick=()=>{localStorage.removeItem('subtitleFontPath');subtitleFontChanged()};syncAssEffectsUI();syncSubtitleFontUI();
$('#reloadSubtitleTracks').onclick=()=>{currentPlaybackContext.subtitleTracks=[];loadMissingSubtitleTracks()};
$('#clearHistory').onclick=()=>{state.history=[];store.set('history',[]);renderHistory();toast('시청 기록을 삭제했습니다.')};
document.querySelector('main').addEventListener('scroll',event=>{const main=event.currentTarget;if($('#allView').classList.contains('active')&&main.scrollTop+main.clientHeight>=main.scrollHeight-700)loadFullCatalog()});
applyCueStyle();
// Keep one continue card per anime, always the most recently updated episode.
function latestHistoryByAnime(items){const seen=new Set();return items.filter(item=>{const key=item.anime?.mal_id||item.anime?.id||item.subtitleTitle||item.name.split(' · ')[0];if(seen.has(key))return false;seen.add(key);return true;});}
// Where an entry plays from (이어서 보기 shows it beside the episode): its source, or 다운로드 for a file on this PC.
const historySourceLabel=h=>{const provider=h.episode?.provider||h.anime?.provider||h.resolveKind||'';return SOURCE_LABELS[provider]||(h.src&&!h.episode?'다운로드':'')};
function renderContinue(){if(typeof continuePreview!=='undefined')continuePreview.stop();const section=$('#continueSection'),rail=$('#continueRail'),latest=latestHistoryByAnime(state.history);section.classList.toggle('hidden',!latest.length);rail.replaceChildren(...latest.slice(0,6).map(h=>{const el=document.createElement('article'),image=historyImage(h),episode=h.episode?.number||h.name.match(/(?:·|EP\.?)\D*(\d+)/i)?.[1]||1;el.className='continue-card';el.dataset.historyKey=h.key||h.src;el.innerHTML=`<div class="continue-thumb"${image?` style="background-image:url('${cssUrl(image)}')"`:''}><span class="continue-play" aria-hidden="true"><svg viewBox="0 0 24 24"><path d="m9 6 9 6-9 6Z"/></svg></span><div class="history-progress"><i style="width:${Math.max(0,Math.min(100,h.progress||0))}%"></i></div></div><b ${h.anime?titleAttr(h.anime):''}>${escapeHtml(storedTitle(h))}</b><span>EP.${escapeHtml(String(episode))} · ${Math.round(Math.max(0,Math.min(100,h.progress||0)))}%${historySourceLabel(h)?` · ${escapeHtml(historySourceLabel(h))}`:''}</span><button type="button" class="continue-episodes" aria-label="회차 목록" title="회차 목록"><svg viewBox="0 0 24 24"><path d="m6 9 6 6 6-6"/></svg></button>`;el.onclick=()=>playHistoryItem(h);el.querySelector('.continue-episodes').onclick=event=>{event.stopPropagation();openContinueEpisodes(h)};if(typeof continuePreview!=='undefined')continuePreview.attach(el,h);return el;}));}
// 이어서 보기 > 회차 (Netflix's episodes from a card of continue watching): the work's episodes, loaded as for playing it
// (see historySeries), to start any of them; one watched before resumes where it was (play()).
let episodeSheet=null;
async function openContinueEpisodes(item){
  const sheet=$('#episodeSheet'),token={};episodeSheet={item,token,episodes:null};
  $('#episodeSheetTitle').textContent=storedTitle(item);$('#episodeSheetMeta').textContent='회차를 불러오는 중...';$('#episodeSheetList').replaceChildren();if(!sheet.open)sheet.showModal();
  const series=await historySeries(item).catch(()=>({anime:item.anime,episodes:[]}));if(episodeSheet?.token!==token)return;
  Object.assign(episodeSheet,series,{episodes:series.episodes.length?series.episodes:item.episode?[item.episode]:[]});renderContinueEpisodes();
}
function renderContinueEpisodes(){
  const {item,episodes}=episodeSheet||{};if(!episodes)return;
  $('#episodeSheetMeta').textContent=episodes.length>1?`${episodes.length}화 · 마지막으로 본 회차 ${episodeTitle(item.episode||{})}`:'회차 목록을 불러오지 못해 마지막으로 본 회차만 보여요.';
  renderEpisodePicks($('#episodeSheetList'),{episodes,current:item.episode,anime:episodeSheet.anime||item.anime,currentLabel:'마지막으로 본 회차',pickCurrent:true,onPick:playSheetEpisode});
}
function playSheetEpisode(episode){
  const {item,anime,episodes}=episodeSheet;$('#episodeSheet').close();
  if(item.episode&&episodeRef(episode)===episodeRef(item.episode)){playHistoryItem(item);return}
  const title=item.subtitleTitle||item.name.split(' · ')[0],context={episode,subtitleTitle:title,image:item.image,comparisonEpisodes:nearbyEpisodes(episodes,episode),seriesEpisodes:episodes,resolveKind:item.resolveKind||(anime?.provider==='linkkf'?'linkkf':undefined),anime};
  resolveIntoPlayer(()=>context.resolveKind==='linkkf'?window.lilac.linkkfResolve(episode):window.lilac.providerResolve(episode),`${title} · ${episodeTitle(episode)}`,context,title,episodeNumberOf(episode)||1);
}
$('#closeEpisodeSheet').onclick=()=>$('#episodeSheet').close();
$('#episodeSheet').addEventListener('click',event=>{if(event.target===$('#episodeSheet'))$('#episodeSheet').close()});
$('#episodeSheet').addEventListener('close',()=>{episodeSheet=null});
init();
// GitHub release auto update: banner + settings controls.
let updateBannerDismissed=false;
function renderUpdate(state={}){
  const status=$('#updateStatus'),apply=$('#applyUpdate'),banner=$('#updateBanner'),text=$('#updateBannerText'),action=$('#updateBannerAction');
  const messages={idle:`현재 버전 ${state.current||''}`,checking:'업데이트를 확인하는 중...',latest:`최신 버전입니다. (v${state.current})`,available:`새 버전 v${state.latest}을 사용할 수 있습니다.`,downloading:`v${state.latest} 다운로드 중${state.percent!=null?` ${state.percent}%`:''}`,ready:`v${state.latest} 설치 준비 완료 · 설치하면 앱이 다시 시작됩니다.`,error:`업데이트 실패: ${state.error||'알 수 없는 오류'}`};
  status.textContent=messages[state.status]||'';
  apply.classList.toggle('hidden',!['available','ready','downloading'].includes(state.status));apply.disabled=state.status==='downloading';apply.textContent=state.status==='ready'?'지금 설치':'업데이트 다운로드';
  // 자동 업데이트 off: no banner over what is being watched; the state shows here in 설정 only.
  $('#autoUpdate').checked=state.auto!==false;
  const show=state.auto!==false&&['available','downloading','ready'].includes(state.status)&&!updateBannerDismissed;banner.classList.toggle('hidden',!show);
  if(show){text.textContent=messages[state.status];action.textContent=state.status==='ready'?'지금 설치':state.status==='downloading'?'다운로드 중':'업데이트';action.disabled=state.status==='downloading'}
}
async function runUpdateAction(){const state=await window.lilac.updateState();try{if(state.status==='ready')await window.lilac.installUpdate();else if(state.status==='available')await window.lilac.downloadUpdate()}catch(e){toast(`업데이트 실패: ${e.message}`)}}
$('#checkUpdate').onclick=async()=>{updateBannerDismissed=false;const state=await window.lilac.checkUpdate();if(state.status==='latest')toast('최신 버전입니다.')};
$('#autoUpdate').onchange=e=>window.lilac.setAutoUpdate(e.target.checked).then(renderUpdate).catch(error=>toast(`설정을 저장하지 못했습니다: ${error.message}`));
$('#applyUpdate').onclick=runUpdateAction;$('#updateBannerAction').onclick=runUpdateAction;$('#updateBannerClose').onclick=()=>{updateBannerDismissed=true;$('#updateBanner').classList.add('hidden')};
// TMDB key (설정 > 한국어 제목 검색): the user's own key overrides the bundled one.
function renderTmdbState(value,message){$('#tmdbKey').value=value?.key||'';$('#tmdbKeyState').textContent=message||(value?.key?'TMDB API 키를 사용 중입니다.':'키가 없으면 AniList·Wikidata로만 찾아서 못 찾는 작품이 많습니다. themoviedb.org 설정 > API에서 발급한 키를 넣어 주세요.')}
window.lilac.tmdbKey().then(value=>renderTmdbState(value)).catch(()=>{});
window.lilac.desktopSettings().then(value=>{$('#trayMode').checked=value.trayEnabled}).catch(()=>{});
$('#trayMode').onchange=async event=>{const input=event.target;input.disabled=true;try{input.checked=(await window.lilac.setTrayMode(input.checked)).trayEnabled}catch(error){input.checked=!input.checked;toast(`트레이 설정을 바꾸지 못했습니다: ${ipcMessage(error)}`)}finally{input.disabled=false}};
// Progress of the catalog Korean title indexes (main process).
function renderCatalogIndex(value){
  if(!value?.sources)return;const step={catalog:'목록 받는 중',wikidata:'Wikidata 확인 중',waiting:'TMDB 대기 중',tmdb:'TMDB로 찾는 중',error:'목록을 받지 못했어요. 30분마다 다시 시도해요'};
  const lines=value.sources.map(source=>{
    const failure={auth:'TMDB API 키나 사용 권한을 확인해 주세요','rate-limit':'TMDB 요청 제한으로 잠시 쉬는 중',timeout:'TMDB 응답 시간이 초과됐어요',network:'TMDB에 연결하지 못했어요',response:'TMDB 응답을 읽지 못했어요',source:'원본 작품 정보를 받지 못했어요',http:`TMDB 서버 요청에 실패했어요${source.error?.status?` (HTTP ${source.error.status})`:''}`};
    const retryMinutes=Math.max(1,Math.ceil(((source.retryAt||Date.now()+60000)-Date.now())/60000));
    const progress=source.status==='tmdb-error'?`${failure[source.error?.code]||'TMDB 요청에 실패했어요'}${source.error?.code==='auth'?'':`. ${retryMinutes}분 뒤 다시 시도해요`}`:step[source.status];
    const count=source.total?(source.korean==null?`${source.label} 전체 ${source.total.toLocaleString()}개를 불러왔어요`:`${source.label} ${source.total.toLocaleString()}개 중 ${source.korean.toLocaleString()}개의 한국어 제목을 알고 있어요`):'';
    return count+(progress?`${count?' (':`${source.label} `}${progress}…${count?')':''}`:'');
  }).filter(Boolean);
  const needsTmdb=!value.tmdb&&value.sources.some(source=>source.korean!=null);
  $('#reanimeIndexState').textContent=lines.length?`${lines.join(' · ')}${needsTmdb?' — TMDB 키를 넣으면 나머지도 찾아요.':''}`:'';
}
window.lilac.onCatalogIndexState(renderCatalogIndex);window.lilac.catalogIndexState().then(renderCatalogIndex).catch(()=>{});
// 번역 API (Gemini, OpenAI, DeepL or Qwen, as in the Android app, or Claude): each one's key, checked when saved, and
// its model (Gemini, OpenAI, Qwen and Claude list the models the key can use). Only the picked API's settings are shown.
const CLOUD_FIELDS={
  gemini:{name:'Gemini',key:'key',model:'model',models:'models',id:'gemini',empty:'aistudio.google.com에서 발급한 API 키를 넣어 주세요.'},
  openai:{name:'OpenAI',key:'openaiKey',model:'openaiModel',models:'openaiModels',id:'openai',empty:'platform.openai.com에서 발급한 API 키를 넣어 주세요.'},
  deepl:{name:'DeepL',key:'deeplKey',id:'deepl',empty:'deepl.com에서 발급한 API 키를 넣어 주세요. 무료 키(끝이 :fx)도 됩니다.'},
  qwen:{name:'Qwen',key:'qwenKey',model:'qwenModel',models:'qwenModels',id:'qwen',empty:'Alibaba Cloud Model Studio에서 발급한 API 키를 넣어 주세요.'},
  claude:{name:'Claude',key:'claudeKey',model:'claudeModel',models:'claudeModels',id:'claude',empty:'console.anthropic.com에서 발급한 Anthropic API 키를 넣어 주세요. Claude 구독과 별개로 API 크레딧 충전이 필요합니다.'}
};
function renderTranslationSettings(value,message,messageFor){
  translationSettings=value||translationSettings;renderLocalAi(value);if(!value)return;
  $('#geminiDownloads').checked=value.translateDownloads===true;$('#prepareNextCloud').checked=value.prepareNextCloud===true;$('#dropCaptions').checked=value.dropCaptions===true;for(const id of ['promptExtra','promptRules'])if(!$(`#${id}`).dataset.dirty)$(`#${id}`).value=value[id]||'';if(value.promptRules)$('.prompt-advanced').open=true;$$('#jimakuTranslateChoices button').forEach(button=>button.classList.toggle('selected',button.dataset.value===(value.jimakuTranslate||'off')));
  $$('#cloudChoices button').forEach(button=>button.classList.toggle('selected',button.dataset.value===value.cloud));$$('.cloud-block').forEach(block=>block.classList.toggle('hidden',block.dataset.cloud!==value.cloud));
  $$('#qwenRegionChoices button').forEach(button=>button.classList.toggle('selected',button.dataset.value===value.qwenRegion));
  for(const field of Object.values(CLOUD_FIELDS)){
    $(`#${field.id}Key`).value=value[field.key]||'';
    if(field.model){const select=$(`#${field.id}Model`),models=value[field.models]||[];select.replaceChildren(...models.map(name=>{const option=document.createElement('option');option.value=name;option.textContent=name;return option}));select.value=value[field.model]||'';select.disabled=!models.length}
    $(`#${field.id}KeyState`).textContent=(messageFor===field.id&&message)||(value[field.key]?`${field.name} API 키를 사용 중입니다${field.model&&value[field.model]?` (${value[field.model]})`:''}.`:field.empty);
  }
  // The player's API buttons carry the picked API's name.
  labelTranslateButtons();
}
window.lilac.geminiSettings().then(value=>renderTranslationSettings(value)).catch(()=>{});
async function saveCloudKey(cloud){
  const field=CLOUD_FIELDS[cloud],button=$(`#save${field.id[0].toUpperCase()+field.id.slice(1)}Key`),state=$(`#${field.id}KeyState`);button.disabled=true;state.textContent='키를 확인하는 중...';
  try{
    const change={[field.key]:$(`#${field.id}Key`).value};if(field.model&&$(`#${field.id}Model`).value)change[field.model]=$(`#${field.id}Model`).value;
    const value=await window.lilac.setGeminiSettings(change);renderTranslationSettings(value,value[field.key]?`키를 확인하고 저장했습니다${field.model&&value[field.model]?` (${value[field.model]})`:''}.`:undefined,cloud);toast(`${field.name} 설정을 저장했습니다.`);
  }catch(error){state.textContent=`저장하지 못했습니다: ${ipcMessage(error)}`}
  finally{button.disabled=false}
}
for(const cloud of Object.keys(CLOUD_FIELDS)){
  const field=CLOUD_FIELDS[cloud];$(`#save${field.id[0].toUpperCase()+field.id.slice(1)}Key`).onclick=()=>saveCloudKey(cloud);
  if(field.model)$(`#${field.id}Model`).onchange=()=>saveTranslation({[field.model]:$(`#${field.id}Model`).value});
}
$$('#cloudChoices button').forEach(button=>button.onclick=()=>saveTranslation({cloud:button.dataset.value}));
$$('#qwenRegionChoices button').forEach(button=>button.onclick=()=>saveTranslation({qwenRegion:button.dataset.value}));
$('#geminiDownloads').onchange=()=>saveTranslation({translateDownloads:$('#geminiDownloads').checked});
$('#prepareNextCloud').onchange=()=>saveTranslation({prepareNextCloud:$('#prepareNextCloud').checked});$('#dropCaptions').onchange=()=>saveTranslation({dropCaptions:$('#dropCaptions').checked});
// 번역 프롬프트: the boxes keep what is typed (dirty) until 저장, when another setting redraws the page.
for(const id of ['promptExtra','promptRules'])$(`#${id}`).oninput=event=>{event.target.dataset.dirty='1'};
async function savePrompt(change,message){
  try{const value=await window.lilac.setGeminiSettings(change);for(const id of ['promptExtra','promptRules'])delete $(`#${id}`).dataset.dirty;renderTranslationSettings(value);toast(message)}catch(error){toast(`저장하지 못했습니다: ${ipcMessage(error)}`)}
}
$('#savePrompt').onclick=()=>savePrompt({promptExtra:$('#promptExtra').value,promptRules:$('#promptRules').value},'번역 프롬프트를 저장했어요. 이후 번역부터 적용돼요.');
$('#resetPrompt').onclick=async()=>{if(await askConfirm('번역 프롬프트를 지우고 앱의 기본 규칙으로 되돌릴까요?',{ok:'되돌리기'}))savePrompt({promptExtra:'',promptRules:''},'번역 프롬프트를 기본으로 되돌렸어요.')};
$('#loadDefaultRules').onclick=async()=>{const box=$('#promptRules');if(box.value.trim()&&!await askConfirm('쓰던 규칙을 기본 규칙으로 바꿀까요?',{ok:'바꾸기'}))return;box.value=await window.lilac.defaultTranslationRules();box.dataset.dirty='1';box.focus()};
// 자막 캐시: how much the subtitle files take, and how much of it no saved subtitle uses.
const megabytes=bytes=>bytes>=1e9?`${(bytes/1e9).toFixed(1)}GB`:`${Math.max(bytes?0.1:0,bytes/1e6).toFixed(1)}MB`;
async function renderSubtitleCache(message){try{const usage=await window.lilac.subtitleCacheUsage();$('#subtitleCacheState').textContent=`${message?`${message} `:''}자막 파일 ${megabytes(usage.total)} 중 ${megabytes(usage.removable)}를 지울 수 있어요.`;$('#cleanSubtitleCache').disabled=!usage.removable}catch{$('#subtitleCacheState').textContent='자막 파일 용량을 확인하지 못했습니다.'}}
$('#cleanSubtitleCache').onclick=async()=>{const button=$('#cleanSubtitleCache');button.disabled=true;try{const result=await window.lilac.cleanSubtitleCache();renderSubtitleCache(`파일 ${result.removed}개(${megabytes(result.bytes)})를 지웠어요.`)}catch(error){toast(`지우지 못했습니다: ${ipcMessage(error)}`);button.disabled=false}};
// 모든 자막 지우기: the saved subtitles and translations of every episode too (fetched and translated again when watched).
$('#clearSubtitleCache').onclick=async()=>{if(!await askConfirm('회차마다 저장된 자막과 번역본까지 모든 자막 파일을 지울까요?\n다음에 볼 때 자막을 다시 받고, 번역도 다시 해야 해요.',{title:'모든 자막 지우기',ok:'모두 지우기',danger:true}))return;const button=$('#clearSubtitleCache');button.disabled=true;try{const result=await window.lilac.clearSubtitleCache();renderSubtitleCache(`파일 ${result.removed}개(${megabytes(result.bytes)})를 지웠어요.`)}catch(error){toast(`지우지 못했습니다: ${ipcMessage(error)}`)}finally{button.disabled=false}};
// 번역 방식 (번역 API / 로컬 AI) and the local models: presets downloaded with progress, or a GGUF file added from disk.
const localModelProgress={};
async function saveTranslation(change){try{renderTranslationSettings(await window.lilac.setGeminiSettings(change))}catch(error){toast(`저장하지 못했습니다: ${ipcMessage(error)}`)}}
// Where the model last ran: all of it on the graphics card, part of it (the CPU sets the pace), or the CPU alone.
const localRunText=run=>run.layers?`마지막 실행: ${run.device||'그래픽카드'} · ${run.layers}/${run.total}층${run.layers<run.total?' (나머지는 CPU라 느림)':''}`:`마지막 실행: CPU만 사용${run.reason?` (${run.reason})`:''}`;
const lowMemoryQuestion=(model,verb)=>`${model.label}은 램이 ${model.ram}GB 이상 필요한데 이 PC는 ${model.memory}GB예요. 번역이 아주 느리거나 PC가 멈출 수 있어요. 그래도 ${verb}?`;
// A stopped download (GitHub issue #26) can be thrown away too: the part already on disk is deleted, so the space comes
// back and 받기 starts over.
function partialDiscardButton(model,discard){
  const button=document.createElement('button');button.type='button';button.className='local-model-action local-model-discard';button.textContent='삭제';
  button.onclick=async()=>{if(!await askConfirm(`${model.label} 모델의 받다 만 파일(${(model.partial/1e9).toFixed(1)}GB)을 삭제할까요?
다시 받으면 처음부터 받아요.`,{ok:'삭제',danger:true}))return;button.disabled=true;try{await discard();toast('받다 만 파일을 삭제했어요.')}catch(error){toast(`삭제하지 못했습니다: ${ipcMessage(error)}`);button.disabled=false}};
  return button;
}
function renderLocalAi(value){
  if(!value)return;
  $('#localModelList').replaceChildren(...(value.localModels||[]).map(model=>{
    // Only a model on disk can be in use; one not downloaded yet shows what it needs instead.
    const row=document.createElement('div'),progress=localModelProgress[model.id],selected=model.installed&&model.id===value.localModel;row.className=`local-model${selected?' selected':''}`;
    const state=selected?'사용 중':model.installed?'받음 · 눌러서 사용':progress!=null?'받는 중':'받지 않음';
    const memoryNote=model.lowMemory?`<small class="local-model-run partial">이 PC의 램 ${model.memory}GB로는 부족해요 (${model.ram}GB 이상). 번역이 아주 느리거나 PC가 멈출 수 있어요.</small>`:'';
    row.innerHTML=`<button type="button" class="local-model-pick"><b>${escapeHtml(model.label)}</b><small>${escapeHtml(model.note||'')}</small>${memoryNote}${model.installed&&model.run?`<small class="local-model-run${model.run.layers<model.run.total||!model.run.layers?' partial':''}">${escapeHtml(localRunText(model.run))}</small>`:''}</button><span class="local-model-state">${state}</span><button type="button" class="local-model-action"></button>`;
    const pick=row.querySelector('.local-model-pick'),action=row.querySelector('.local-model-action');pick.disabled=!model.installed||selected;pick.onclick=async()=>{if(!model.lowMemory||await askConfirm(lowMemoryQuestion(model,'쓸까요'),{ok:'쓰기'}))saveTranslation({localModel:model.id})};
    // While it downloads the button stops it; a stopped (or broken off) download goes on from where it was.
    if(progress!=null){action.textContent=`받는 중 ${progress}% · 취소`;action.onclick=()=>window.lilac.cancelLocalModelInstall(model.id)}
    else if(model.installed){action.textContent=model.path?'목록에서 빼기':'삭제';action.onclick=async()=>{if(!await askConfirm(`${model.label} 모델을 ${model.path?'목록에서 뺄까요':'삭제할까요'}?`,{ok:model.path?'목록에서 빼기':'삭제',danger:!model.path}))return;renderTranslationSettings(await window.lilac.removeLocalModel(model.id))}}
    else{action.textContent=model.partial?`이어 받기 · ${Math.round(model.partial/model.size*100)}% 받음`:`받기 · ${(model.size/1e9).toFixed(1)}GB`;action.onclick=async()=>{if(!model.lowMemory||await askConfirm(lowMemoryQuestion(model,'받을까요'),{ok:'받기'}))installLocalModel(model.id)};if(model.partial)action.before(partialDiscardButton(model,()=>window.lilac.removeLocalModel(model.id).then(renderTranslationSettings)))}
    if(model.path){
      row.classList.add('local-model-custom');
      const options=document.createElement('details');options.className='local-model-options';
      options.innerHTML='<summary>번역 입력 설정</summary><div class="local-model-fields"><label>입력 형식<select class="local-input-mode"><option value="auto">자동 · 모델 템플릿</option><option value="chat">일반 지시문</option><option value="translation">원문 + 언어 지정</option></select></label><label>원문 언어<select class="local-source-language"><option value="auto">자동</option><option value="ja">일본어</option><option value="en">영어</option><option value="zh">중국어</option><option value="ko">한국어</option></select></label><label class="local-prompt-field">사용자 프롬프트<textarea rows="4" maxlength="8000" placeholder="Translate the following text into Korean. Output only the translation.\n\n{text}"></textarea><small>비워 두면 기본 프롬프트 사용 · {text}: 원문 · {source_lang}: 원문 언어 · {target_lang}: ko</small></label><small class="local-prompt-note" hidden>번역 전용 모델(TranslateGemma 등)이라 프롬프트를 쓰지 않아요. 이런 모델은 지시를 따르지 않고 프롬프트까지 번역해서 자막에 나옵니다. 효과음·화자 이름은 위의 <b>효과음·화자 이름 빼고 번역</b>으로 뺄 수 있어요.</small><button type="button" class="local-options-save">저장</button></div>';
      const mode=options.querySelector('.local-input-mode'),language=options.querySelector('.local-source-language'),prompt=options.querySelector('textarea'),save=options.querySelector('.local-options-save');
      mode.value=model.inputMode||'auto';language.value=model.sourceLanguage||'auto';prompt.value=model.customPrompt||'';
      // A translation-only model (its template takes the source and the languages) is never asked with a prompt in 자동.
      const update=()=>{const languageOnly=mode.value==='translation'||mode.value==='auto'&&model.translationOnly;options.querySelector('.local-prompt-field').hidden=languageOnly;options.querySelector('.local-prompt-note').hidden=!(mode.value==='auto'&&model.translationOnly)};mode.onchange=update;update();
      save.onclick=async()=>{save.disabled=true;try{renderTranslationSettings(await window.lilac.setLocalModelOptions(model.id,{inputMode:mode.value,sourceLanguage:language.value,customPrompt:mode.value==='auto'&&model.translationOnly?'':prompt.value}));toast('번역 입력 설정을 저장했어요.')}catch(error){toast(`저장하지 못했습니다: ${ipcMessage(error)}`);save.disabled=false}};
      row.append(options);
    }
    return row;
  }));
}
async function installLocalModel(id){
  localModelProgress[id]=0;renderLocalAi(translationSettings);
  try{const value=await window.lilac.installLocalModel(id);delete localModelProgress[id];const model=(value.localModels||[]).find(item=>item.id===id);renderTranslationSettings(await window.lilac.setGeminiSettings({localModel:id}));toast(`${model?.label||'모델'}을 받았습니다.`)}
  catch(error){delete localModelProgress[id];renderTranslationSettings(await window.lilac.geminiSettings().catch(()=>translationSettings));toast(/받기를 멈췄습니다/.test(ipcMessage(error))?ipcMessage(error):`모델을 받지 못했습니다: ${ipcMessage(error)}`)}
}
window.lilac.onLocalModelProgress(({id,done,total,finished,error})=>{if(finished||error)return;const percent=Math.floor(done/Math.max(1,total)*100);if(localModelProgress[id]!==percent){localModelProgress[id]=percent;renderLocalAi(translationSettings)}});
$$('#jimakuTranslateChoices button').forEach(button=>button.onclick=()=>saveTranslation({jimakuTranslate:button.dataset.value}));
// 실행 환경 (llama.cpp): the build for this PC's graphics card downloaded ahead of the first translation, like Whisper's.
let localRuntimeState=null;
const runtimeSize=size=>size>=1e8?`약 ${Math.round(size/1e8)*100}MB`:`약 ${Math.max(1,Math.round(size/1e6))}MB`;
async function renderLocalRuntime(value){
  value||=await window.lilac.localRuntimeStatus().catch(()=>null);if(!value)return;localRuntimeState=value;
  const {best,installed,installing,size}=value,button=$('#localRuntimeInstall');
  $('#localRuntimeState').textContent=installing?`llama.cpp(${installing.label}) 받는 중${installing.total?` ${Math.floor(installing.done/installing.total*100)}%`:'…'}`
    :installed.length?`설치됨 · ${installed.join(', ')}${best.installed?'':best.kind==='vulkan'?` · 안 될 때 쓰는 Vulkan판(${runtimeSize(size)})도 받아 둘 수 있어요.`:` · 이 PC 그래픽카드용 ${best.label}판(${runtimeSize(size)})을 받으면 더 빨라져요.`}`
    :`아직 받지 않았어요. 이 PC에는 llama.cpp ${best.label}판${best.kind==='vulkan'?'':'(안 될 때를 위한 Vulkan판 포함)'}, ${runtimeSize(size)}을 받습니다. 받지 않으면 처음 번역할 때 받아요.`;
  button.classList.toggle('hidden',!installing&&best.installed);button.disabled=Boolean(installing);
  button.textContent=installing?'받는 중…':installed.length?`${best.label}판 받기 · ${runtimeSize(size)}`:`설치 · ${runtimeSize(size)}`;
}
$('#localRuntimeInstall').onclick=async()=>{
  renderLocalRuntime({...(localRuntimeState||{best:{label:'llama.cpp'},installed:[],size:0}),installing:{label:localRuntimeState?.best?.label||'llama.cpp',done:0,total:0}});
  try{await window.lilac.installLocalRuntime();toast('llama.cpp를 받았어요.')}
  catch(error){toast(`llama.cpp를 받지 못했습니다: ${ipcMessage(error)}`)}
  finally{renderLocalRuntime()}
};
window.lilac.onLocalRuntimeProgress(value=>{if(localRuntimeState)renderLocalRuntime({...localRuntimeState,installing:value})});
$('#addLocalModel').onclick=async()=>{try{const value=await window.lilac.addLocalModelFile();if(value)renderTranslationSettings(value)}catch(error){toast(ipcMessage(error))}};
$('#saveTmdbKey').onclick=async()=>{const button=$('#saveTmdbKey');button.disabled=true;$('#tmdbKeyState').textContent='키를 확인하는 중...';try{const value=await window.lilac.setTmdbKey($('#tmdbKey').value);renderTmdbState(value,value.key?'키를 확인하고 저장했습니다.':undefined);toast('TMDB 설정을 저장했습니다.')}catch(e){$('#tmdbKeyState').textContent=`저장하지 못했습니다: ${String(e.message||e).replace(/^Error invoking remote method '[^']+': (?:Error: )?/,'')}`}finally{button.disabled=false}};
// 설정 > 연결 (WireGuard): this app's traffic alone through a WireGuard tunnel (see electron/wireguard-proxy.cjs).
const WG_STATES={off:'꺼져 있어요.',installing:'wireproxy를 받는 중...',starting:'WireGuard 터널을 여는 중...',connecting:'VPN 서버에 연결하는 중...',connected:'연결됨: 이 앱의 통신이 VPN 서버를 거치고 있어요.',error:'연결하지 못했어요.'};
function renderWireguard(value={}){
  const loaded=Boolean(value.loaded),on=Boolean(value.enabled);$('#wgEnabled').checked=on;$('#wgEnabled').disabled=!loaded;$('#wgRemove').disabled=!loaded;
  $('#wgState').textContent=!loaded?'먼저 설정 파일을 불러와 주세요.':!on?'꺼져 있어요.':value.status==='connected'?WG_STATES.connected:value.message||WG_STATES[value.status]||'';
  $('#wgFile').textContent=loaded?`${value.name||'wireguard.conf'}${value.endpoint?` · 서버 ${value.endpoint}`:''}${value.sealed?'':' · 이 컴퓨터에서는 암호화할 수 없어 그대로 저장했어요'}${value.dropped?.length?` · 쓰지 않는 항목: ${value.dropped.join(', ')}`:''}`:'불러온 설정 파일이 없습니다.';
}
const wireguardFailed=error=>{toast(ipcMessage(error));window.lilac.wireguardStatus().then(renderWireguard).catch(()=>{})};
window.lilac.wireguardStatus().then(renderWireguard).catch(()=>{});window.lilac.onWireguardState?.(renderWireguard);
$('#wgChoose').onclick=()=>window.lilac.wireguardChoose().then(renderWireguard,wireguardFailed);
$('#wgEnabled').onchange=event=>{const on=event.target.checked;$('#wgState').textContent=on?WG_STATES.starting:'끄는 중...';window.lilac.wireguardEnable(on).then(renderWireguard,wireguardFailed)};
$('#wgRemove').onclick=async()=>{if(await askConfirm('불러온 WireGuard 설정을 지울까요? 켜져 있었다면 바로 연결로 돌아갑니다.',{ok:'지우기',danger:true}))window.lilac.wireguardRemove().then(renderWireguard,wireguardFailed)};
window.lilac.onUpdateState(renderUpdate);window.lilac.updateState().then(value=>{$('#appVersion').textContent=`Version ${value.current}`;renderUpdate(value);showChangelogIfUpdated(value.current)});
// Release notes (GitHub Markdown) as plain HTML: headings, lists, paragraphs, bold, code and https links.
function releaseNotesHtml(text){
  const inline=value=>escapeHtml(value).replace(/`([^`]+)`/g,'<code>$1</code>').replace(/\*\*([^*]+)\*\*/g,'<b>$1</b>').replace(/\[([^\]]+)\]\((https:\/\/[^)\s"'<>]+)\)/g,'<a href="$2" data-external>$1</a>');
  let html='',list=false;const close=()=>{if(list){html+='</ul>';list=false}};
  for(const raw of String(text||'').replace(/\r/g,'').split('\n')){
    const line=raw.trimEnd(),heading=line.match(/^#{1,6}\s+(.*)/),item=line.match(/^\s*(?:[-*+]|\d+\.)\s+(.*)/);
    if(heading){close();html+=`<h4>${inline(heading[1])}</h4>`}
    else if(item){if(!list){html+='<ul>';list=true}html+=`<li>${inline(item[1])}</li>`}
    else if(!line.trim())close();
    else{close();html+=`<p>${inline(line)}</p>`}
  }
  close();return html;
}
// Shown once on the first start of each version, a fresh install included.
async function showChangelogIfUpdated(version){
  let seen=null;try{seen=localStorage.getItem('lastSeenVersion');localStorage.setItem('lastSeenVersion',version)}catch{return}
  if(seen===version)return;
  const data=await window.lilac.updateNotes().catch(()=>null),dialog=$('#changelogDialog');
  $('#changelogTitle').textContent=`v${version} 변경 사항`;
  // Release texts start with their own "## v0.3.19" heading, which the dialog title already says.
  const notes=String(data?.notes||'').replace(/^\s*#{1,6}\s*v?\d+(?:\.\d+)+\s*(?:\n|$)/,'').trim();
  $('#changelogBody').innerHTML=notes?releaseNotesHtml(notes):'<p>변경 사항을 불러오지 못했어요. GitHub 릴리스에서 확인할 수 있어요.</p>';
  $('#changelogLink').classList.toggle('hidden',!data?.url);$('#changelogLink').onclick=()=>window.lilac.openExternal(data.url);
  if(!dialog.open)dialog.showModal();
}
$('#changelogClose').onclick=()=>$('#changelogDialog').close();
$('#changelogBody').addEventListener('click',event=>{const link=event.target.closest('a[data-external]');if(link){event.preventDefault();window.lilac.openExternal(link.href)}});

// 기기 동기화 (src/device-sync.js): 내 목록 and 시청 기록 through the owner's LilacAnime server, connected in 설정 > 기기
// 동기화. It runs when the app opens, when it comes back to the front, every 5 minutes, and a little after either list
// changes here (a history entry while playing at most every 30 s, as its progress is saved every few seconds).
const deviceSync=(()=>{
  let server='',connected=false,timer=null,due=0,lastRun=0;
  const formatAt=at=>new Date(at).toLocaleTimeString('ko-KR',{hour:'2-digit',minute:'2-digit'});
  const show=text=>{$('#syncState').textContent=text};
  const engine=LilacSync.createSync({
    api:{push:items=>window.lilac.syncRequest('POST','/api/sync',{items}),pull:since=>window.lilac.syncRequest('GET',`/api/sync?since=${since}`)},
    read:()=>({library:state.library,history:state.history}),
    // Written past store.set, so taking in the other device's changes does not schedule another sync.
    write:({library,history})=>{state.library=library;state.history=history;localStorage.setItem('library',JSON.stringify(library));localStorage.setItem('history',JSON.stringify(history));renderLibrary();renderContinue()},
    // What was synced with one server says nothing about another: a new address starts over.
    state:{get:()=>{const saved=store.get('deviceSync',null);return saved?.server===server?saved:{server}},set:value=>localStorage.setItem('deviceSync',JSON.stringify({...value,server}))},
    status:async info=>{
      if(info.state==='syncing')return show('동기화하는 중...');
      if(info.state==='done')return show(`${server}에 연결됨 · 마지막 동기화 ${formatAt(info.at)}`);
      const status=await window.lilac.syncStatus().catch(()=>null);
      if(status&&!status.connected){await refresh();return show('서버가 이 기기를 받지 않습니다. 비밀번호가 바뀌었다면 새 비밀번호로 다시 연결하세요.')}
      show(`동기화하지 못했습니다: ${ipcMessage(info.error)}`);
    }});
  const run=()=>{clearTimeout(timer);timer=null;due=0;if(!connected)return;lastRun=Date.now();engine.run()};
  // A later request never pushes a sooner one back (history is saved every few seconds while playing).
  const soon=delay=>{if(!connected)return;const at=Date.now()+delay;if(timer&&due<=at)return;clearTimeout(timer);due=at;timer=setTimeout(run,delay)};
  async function refresh(){
    const status=await window.lilac.syncStatus().catch(()=>({server:'',connected:false}));
    server=status.server;connected=status.connected;
    if(server&&!$('#syncServer').value)$('#syncServer').value=server;
    $('#syncNow').hidden=!connected;$('#syncDisconnect').hidden=!connected;$('#syncConnect').textContent=connected?'다시 연결':'연결';
    if(!connected)show(server?'연결이 끊겨 있습니다. 비밀번호를 넣고 연결하세요.':'연결된 서버가 없습니다.');
    else if(!engine.running)show(`${server}에 연결됨`);
    return status;
  }
  $('#syncConnect').onclick=async()=>{
    const button=$('#syncConnect');button.disabled=true;show('서버에 연결하는 중...');
    try{await window.lilac.syncConnect($('#syncServer').value,$('#syncPassword').value);$('#syncPassword').value='';await refresh();run()}
    catch(error){show(ipcMessage(error))}finally{button.disabled=false}
  };
  $('#syncPassword').addEventListener('keydown',event=>{if(event.key==='Enter')$('#syncConnect').click()});
  $('#syncNow').onclick=()=>run();
  $('#syncDisconnect').onclick=async()=>{await window.lilac.syncDisconnect();await refresh()};
  window.deviceSyncChanged=key=>soon(key==='history'?30000:3000);
  window.addEventListener('focus',()=>{if(Date.now()-lastRun>60000)soon(1000)});
  setInterval(()=>soon(0),5*60*1000);
  refresh().then(status=>{if(status.connected)soon(3000)});
  return {run,refresh};
})();
