'use strict';
const C=require('./providers/common');
const Apple=require('./providers/apple');
const MusicBrainz=require('./providers/musicbrainz');
const Audius=require('./providers/audius');
const Wikidata=require('./providers/wikidata');
const InternetArchive=require('./providers/internet-archive');

function status(source,rows,error){
  const label=source==='apple_title_fallback' ? 'Apple — title-focused search'
    : source.startsWith('audius_')
      ? 'Audius — '+({tracks:'tracks',artists:'artists'}[source.slice('audius_'.length)]||'')
      : C.sourceLabel(source);
  return {source,label,status:error?'unavailable':rows?.length?'available':'no_results',
    count:rows?.length||0,message:error?String(error.message||'Unavailable').slice(0,160):null,
    httpStatus:error?.status||null,retryAfter:error?.retryAfter||null};
}
async function searchMusic(query,options={}){
  const q=String(query||'').trim().slice(0,120);
  if(q.length<2)return {query:q,total:0,count:0,items:[],providerStatuses:[],resultState:'empty_query'};
  const types=(options.types?.length?options.types:['song','album','artist']).filter(x=>['song','album','artist'].includes(x));
  const all=types.length>1;
  const jobs=[];
  const appleQuery=types.length===1&&types[0]==='artist'?q:(titleFocusedQuery(q)||q);
  if(types.length>1)jobs.push(['apple',()=>Apple.searchAll(appleQuery,{limit:50,country:C.hasArabic(q)?'eg':'us'})]);
  else for(const kind of types)jobs.push(['apple',()=>Apple.search(appleQuery,kind,{limit:50,country:C.hasArabic(q)?'eg':'us'})]);
  // MusicBrainz is rate-limited to one request/second; keep one independent query
  // for the main requested type rather than serially blocking the other providers.
  const mbKind=all?'song':types[0];
  jobs.push(['musicbrainz',()=>MusicBrainz.search(q,mbKind,{limit:40})]);
  jobs.push(['wikidata',()=>Wikidata.search(q,all?null:types[0],{limit:15})]);
  if(types.includes('song'))jobs.push(['audius',()=>Audius.search(q,'song',{limit:25})]);
  if(types.includes('artist'))jobs.push(['audius',()=>Audius.search(q,'artist',{limit:15})]);
  if(types.includes('song'))jobs.push(['internet_archive',()=>InternetArchive.search(q,{limit:8})]);

  const settled=await Promise.allSettled(jobs.map(([,run])=>run()));
  const providerStatuses=[],music=[],archive=[];
  settled.forEach((r,i)=>{
    const source=jobs[i][0];
    if(r.status==='rejected'){providerStatuses.push(status(source,null,r.reason));return;}
    const rows=r.value||[];
    providerStatuses.push(status(source,rows,null));
    for(const item of rows){
      if(item.kind==='archive')archive.push(item);
      else if(item.kind==='work'||types.includes(item.kind))music.push(item);
    }
  });
  const ranked=C.merge(music,q);
  const archival=archive.map(x=>({...x,score:C.score(x,q)-60})).sort((a,b)=>b.score-a.score).slice(0,6);
  const combined=ranked.concat(archival);
  const offset=Math.max(0,Number(options.offset)||0),limit=Math.min(80,Math.max(1,Number(options.limit)||48));
  const items=combined.slice(offset,offset+limit);
  const available=providerStatuses.filter(x=>x.status!=='unavailable').length;
  const failed=providerStatuses.filter(x=>x.status==='unavailable').length;
  return {query:q,total:combined.length,count:items.length,items,providerStatuses,
    resultState:items.length?(failed?'partial':'results'):(available?'no_results':'providers_unavailable')};
}

async function searchMusicFast(query,options={}){
  const q=String(query||'').trim().slice(0,120);
  if(q.length<2)return {query:q,items:[],providerStatuses:[],resultState:'empty_query'};
  const types=(options.types?.length?options.types:['song','album','artist']).filter(x=>['song','album','artist'].includes(x));
  const jobs=[];
  const appleQuery=types.length===1&&types[0]==='artist'?q:(titleFocusedQuery(q)||q);
  if(types.length>1)jobs.push(['apple',()=>Apple.searchAll(appleQuery,{limit:50,country:C.hasArabic(q)?'eg':'us'})]);
  else jobs.push(['apple',()=>Apple.search(appleQuery,types[0]||'song',{limit:50,country:C.hasArabic(q)?'eg':'us'})]);
  const settled=await Promise.allSettled(jobs.map(([,run])=>run()));
  const providerStatuses=[],items=[];
  settled.forEach((r,i)=>{
    const source=jobs[i][0];
    if(r.status==='rejected'){providerStatuses.push(status(source,null,r.reason));return;}
    const rows=r.value||[];providerStatuses.push(status(source,rows,null));
    rows.forEach(item=>{if(types.includes(item.kind))items.push(item);});
  });
  const ranked=C.merge(items,q);
  const available=providerStatuses.filter(x=>x.status!=='unavailable').length;
  const failed=providerStatuses.some(x=>x.status==='unavailable');
  return {query:q,items:ranked,providerStatuses,resultState:ranked.length?(failed?'partial':'results'):(available?'no_results':'providers_unavailable')};
}

function titleFocusedQuery(query){
  const raw=String(query||'').trim();
  const words=raw.split(/\s+/).filter(Boolean);
  if(words.length<2)return '';
  if(C.hasArabic(raw)){
    const split=Math.ceil(words.length/2);
    const candidate=words.slice(0,split).join(' ');
    return candidate.length>=2?candidate:'';
  }
  let split=words.length===2?1:Math.floor(words.length/2);
  if(words[0].toLowerCase()==='the'&&words.length>=4)split=2;
  else if(words.length>=6)split=1;
  const candidate=words.slice(split).join(' ');
  return candidate.length>=2?candidate:'';
}

async function searchMusicAdditional(query,options={},onProvider=()=>{}){
  const q=String(query||'').trim().slice(0,120);
  if(q.length<2)return {items:[],providerStatuses:[],resultState:'empty_query'};
  const types=(options.types?.length?options.types:['song','album','artist']).filter(x=>['song','album','artist'].includes(x));
  const all=types.length>1;
  const jobs=[];
  // At most one MusicBrainz request per search. Search the selected entity
  // when a type filter is active, otherwise use recordings; Apple and Wikidata
  // cover the additional entity types without exceeding MusicBrainz limits.
  const mbKind=all?'song':(types[0]||'song');
  jobs.push(['musicbrainz',()=>MusicBrainz.search(q,mbKind,{limit:40})]);
  jobs.push(['wikidata',()=>Wikidata.search(q,all?null:types[0],{limit:15})]);
  if(types.includes('song'))jobs.push(['audius_tracks',()=>Audius.search(q,'song',{limit:25})]);
  if(types.includes('artist'))jobs.push(['audius_artists',()=>Audius.search(q,'artist',{limit:15})]);
  if(types.includes('song'))jobs.push(['internet_archive',()=>InternetArchive.search(q,{limit:8})]);
  const providerStatuses=[],music=[],archive=[];
  await Promise.all(jobs.map(async([source,run])=>{
    try{
      const rows=await run();
      providerStatuses.push(status(source,rows,null));
      for(const item of rows){if(item.kind==='archive')archive.push(item);else if(item.kind==='work'||types.includes(item.kind))music.push(item);}
      const sorted=C.merge(music,q).concat(archive.map(x=>({...x,score:C.score(x,q)-60})).sort((a,b)=>b.score-a.score).slice(0,6));
      onProvider({sourceStatus:providerStatuses.find(x=>x.source===source),items:sorted,providerStatuses:[...providerStatuses]});
    }catch(error){
      providerStatuses.push(status(source,null,error));
      onProvider({sourceStatus:providerStatuses.find(x=>x.source===source),items:C.merge(music,q).concat(archive),providerStatuses:[...providerStatuses]});
    }
  }));
  const items=C.merge(music,q).concat(archive.map(x=>({...x,score:C.score(x,q)-60})).sort((a,b)=>b.score-a.score).slice(0,6));
  const available=providerStatuses.filter(x=>x.status!=='unavailable').length;
  const failed=providerStatuses.some(x=>x.status==='unavailable');
  return {items,providerStatuses,resultState:items.length?(failed?'partial':'results'):(available?'no_results':'providers_unavailable')};
}

async function lookupExternal(source,kind,id){
  if(source==='itunes')return Apple.lookup(id,kind);
  if(source==='upc'||source==='itunes_upc')return Apple.lookupUPC(id);
  if(source==='musicbrainz')return MusicBrainz.lookup(id,kind);
  if(source==='audius')return Audius.lookup(id,kind);
  if(source==='wikidata'){
    const entity=await Wikidata.lookup(id);
    if(!entity)return null;
    const label=entity.labels?.en?.value||entity.labels?.ar?.value||'';
    const item=await Wikidata.toItemWithPerformers({id:String(id),label},entity);
    return item&&item.kind===kind?item:null;
  }
  throw new Error('Unsupported music source');
}

async function fallbackDetail(kind,context={}){
  if(!context.title)return null;
  const query=String(context.title).trim();
  const country=C.hasArabic(query)?'eg':'us';
  try{
    const rows=await Apple.search(query,kind,{limit:50,country});
    const match=rows.find(x=>{
      const title=C.fold(x.title),want=C.fold(context.title);
      const artist=C.fold(x.artistName),expectedArtist=C.fold(context.artist);
      const exactTitle=!!title&&!!want&&(title===want||title.includes(want)||want.includes(title));
      const exactArtist=!expectedArtist||artist===expectedArtist;
      const exactVariant=C.variantTags(x.title).join('|')===C.variantTags(context.title).join('|');
      const exactDuration=!context.duration||!x.duration||Math.abs(Number(x.duration)-Number(context.duration))<=2;
      const exactYear=!context.year||!x.year||String(x.year).slice(0,4)===String(context.year).slice(0,4);
      return exactTitle&&exactArtist&&exactVariant&&exactDuration&&exactYear;
    });
    if(match)return match;
  }catch(_){}
  if(kind==='song'){
    try{
      const rows=await Audius.search([context.artist,context.title].filter(Boolean).join(' '),'song',{limit:25});
      return rows.find(x=>{
        const title=C.fold(x.title),want=C.fold(context.title);
        const artist=C.fold(x.artistName),expectedArtist=C.fold(context.artist);
        return !!title&&!!want&&(title===want||title.includes(want)||want.includes(title))&&
          (!expectedArtist||artist===expectedArtist)&&
          C.variantTags(x.title).join('|')===C.variantTags(context.title).join('|');
      })||null;
    }catch(_){}
  }
  return null;
}
async function fallbackByMusicBrainzId(kind,id){
  try{return await Wikidata.byMusicBrainz(id,kind);}catch(_){return null;}
}
function providerStatus(){
  return {musicbrainz:MusicBrainz.status(),cache:'bounded in-memory only'};
}
module.exports={searchMusic,searchMusicFast,searchMusicAdditional,lookupExternal,fallbackDetail,fallbackByMusicBrainzId,providerStatus,
  sourceLabel:C.sourceLabel,fold:C.fold,score:C.score,titleFocusedQuery};
