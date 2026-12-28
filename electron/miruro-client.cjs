const zlib = require('node:zlib');

function createMiruroApi(miruroRequest, MIRURO_WEB = 'https://www.miruro.to') {
  // The site's own catalog API (AniList data under Miruro ids). Answers are gzip XORed with "miruro/catalog"; lists take
  // 12 or 15 entries a page and are paged with a cursor. Asked from a hidden Miruro page in the background (miruro-browser).
  const MIRURO_KEY=Buffer.from('miruro/catalog');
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
  return miruroApi;
}

function createHlsProbe(fetch, userAgent = 'Mozilla/5.0') {
  // The best variant of an HLS playlist and the speed of one of its segments (KB/s). The variant is FFmpeg's program id
  // (variants in playlist order), so a download fetches one quality instead of all of them (Miruro masters list 1080p,
  // 720p and 360p).
  async function hlsProbe(url,headers={},options={}){
    const origin=new URL(url).origin;
    const publicHeaders=Object.fromEntries(Object.entries(headers).filter(([key])=>/^(origin|referer|user-agent)$/i.test(key)));
    const get=async(target,timeout)=>{const response=await fetch(target,{signal:options.signal?AbortSignal.any([options.signal,AbortSignal.timeout(timeout)]):AbortSignal.timeout(timeout),headers:{'User-Agent':userAgent,...(new URL(target).origin===origin?headers:publicHeaders)}});if(!response.ok)throw new Error(`HTTP ${response.status}`);return response};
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
    const mediaOrigins=new Set([new URL(url).origin,new URL(base).origin]);
    for(const item of variants)mediaOrigins.add(new URL(item.uri,url).origin);
    for(const item of segments)mediaOrigins.add(new URL(item.uri,base).origin);
    return {mediaOrigins:[...mediaOrigins],program:variants.length>1?program:null,speed:Math.min(...speeds),requiredSpeed:Math.max(bitrate/8/1024,duration?size/1024/duration:0)*1.5};
  }
  return hlsProbe;
}

module.exports = { createMiruroApi, createHlsProbe };
