'use strict';
const C=require('./providers/common');
const Apple=require('./providers/apple');
const MusicBrainz=require('./providers/musicbrainz');
const Audius=require('./providers/audius');
const Wikidata=require('./providers/wikidata');
const InternetArchive=require('./providers/internet-archive');

function status(source,rows,error){
  return {source,label:C.sourceLabel(source),status:error?'unavailable':rows?.length?'available':'no_results',
    count:rows?.length||0,message:error?String(error.message||'Unavailable').slice(0,160):null,
    httpStatus:error?.status||null,retryAfter:error?.retryAfter||null};
}
async function searchMusic(query,options={}){
  const q=String(query||'').trim().slice(0,120);
  if(q.length<2)return {query:q,total:0,count:0,items:[],providerStatuses:[],resultState:'empty_query'};
  const types=(options.types?.length?options.types:['song','album','artist']).filter(x=>['song','album','artist'].includes(x));
  const all=types.length>1;
  const jobs=[];
  if(types.length>1)jobs.push(['apple',()=>Apple.searchAll(q,{limit:50,country:'eg'})]);
  else for(const kind of types)jobs.push(['apple',()=>Apple.search(q,kind,{limit:50,country:'eg'})]);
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

async function lookupExternal(source,kind,id){
  if(source==='itunes')return Apple.lookup(id,kind);
  if(source==='upc'||source==='itunes_upc')return Apple.lookupUPC(id);
  if(source==='musicbrainz')return MusicBrainz.lookup(id,kind);
  if(source==='audius')return Audius.lookup(id,kind);
  if(source==='wikidata'){
    const entity=await Wikidata.lookup(id);
    if(!entity)return null;
    const label=entity.labels?.en?.value||entity.labels?.ar?.value||'';
    const item=Wikidata.toItem({id:String(id),label},entity);
    return item&&item.kind===kind?item:null;
  }
  throw new Error('Unsupported music source');
}

async function fallbackDetail(kind,context={}){
  if(!context.title)return null;
  const query=[context.title,context.artist].filter(Boolean).join(' ');
  for(const country of ['eg','us']){
    try{
      const rows=await Apple.search(query,kind,{limit:50,country});
      const match=rows.find(x=>{
        const t=C.fold(x.title),want=C.fold(context.title),a=C.fold(x.artistName),artist=C.fold(context.artist);
        const exactTitle=!!t&&!!want&&(t===want||t.includes(want)||want.includes(t));
        const exactArtist=!artist||a===artist;
        const exactVariant=C.variantTags(x.title).join('|')===C.variantTags(context.title).join('|');
        const exactDuration=!context.duration||!x.duration||Math.abs(Number(x.duration)-Number(context.duration))<=2;
        const exactYear=!context.year||!x.year||String(x.year).slice(0,4)===String(context.year).slice(0,4);
        return exactTitle&&exactArtist&&exactVariant&&exactDuration&&exactYear;
      });
      if(match)return match;
    }catch(_){}
  }
  if(kind==='song'){
    try{
      const rows=await Audius.search(query,'song',{limit:25});
      return rows.find(x=>{
        const t=C.fold(x.title),want=C.fold(context.title),a=C.fold(x.artistName),artist=C.fold(context.artist);
        return !!t&&!!want&&(t===want||t.includes(want)||want.includes(t))&&(!artist||a===artist)&&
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
module.exports={searchMusic,lookupExternal,fallbackDetail,fallbackByMusicBrainzId,providerStatus,
  sourceLabel:C.sourceLabel,fold:C.fold};
