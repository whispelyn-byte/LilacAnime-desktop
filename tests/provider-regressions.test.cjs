const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs'),vm=require('node:vm');
function section(file,start,end){
  const source=fs.readFileSync(require.resolve(file),'utf8');
  const from=source.indexOf(start),to=source.indexOf(end,from);
  assert.ok(from>=0&&to>from);
  return source.slice(from,to);
}
test('an OVA keeps its subtitle and rejects a related movie',async()=>{
  const title='Girls und Panzer: Special Trip';
  let name='Girls und Panzer';
  const scope={titleCompareKey:s=>s.toLowerCase(),siblingTitle:()=>false,
    tmdbFetch:async(path,{query,language})=>{
      assert.equal(path,'/search/movie');
      assert.equal(query,title);
      return {results:[{id:1,genre_ids:[16],title:language==='ko-KR'?'특별 여행':name}]};
    }};
  vm.runInNewContext(section('../electron/main.cjs','async function tmdbPick(','let tmdbOverviewDisk'),scope);
  const lookup=()=>scope.tmdbKoreanTitles([title],{type:'OVA',light:true});
  assert.equal((await lookup()).length,0);
  name=title;
  assert.equal((await lookup())[0],'특별 여행');
});
test('a stalled RE:Anime request expires without replacing a newer selection',()=>{
  const code=section('../src/app.js','  const remote=[','  const searchTitle=subtitleTitle');
  for(const newer of [false,true]){
    const scope={requestId:1,playbackRequestId:newer?2:1,context:{episode:{provider:'reanime'}},
      currentPlaybackContext:{resolving:true},setTimeout:fn=>scope.expire=fn,$:()=>({classList:{remove(){}}})};
    vm.runInNewContext(code,scope);
    scope.expire();
    assert.equal(scope.currentPlaybackContext.resolving,newer);
    assert.equal(scope.playbackRequestId,2);
  }
});
