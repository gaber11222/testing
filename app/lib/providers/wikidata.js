'use strict';
const C=require('./common');
const P={INSTANCE:'P31',ARTIST:'P434',WORK:'P435',GROUP:'P436',RECORDING:'P4404',PERFORMER:'P175',DATE:'P577',IMAGE:'P18'};
let wikidataQueue=Promise.resolve();
let lastWikidataAt=0;
let wikidataCooldownUntil=0;

function retrySeconds(value,fallback=120){
  const raw=String(value||'').trim();
  if(/^\d+(\.\d+)?$/.test(raw))return Math.max(1,Math.min(1800,Number(raw)));
  const parsed=Date.parse(raw);
  if(Number.isFinite(parsed))return Math.max(1,Math.min(1800,(parsed-Date.now())/1000));
  return fallback;
}

async function wikidataJson(url,options={}){
  const task=wikidataQueue.then(async()=>{
    if(Date.now()<wikidataCooldownUntil){
      const error=new Error('Wikidata is in rate-limit cooldown');
      error.status=429;
      error.retryAfter=String(Math.ceil((wikidataCooldownUntil-Date.now())/1000));
      throw error;
    }
    const wait=Math.max(0,1000-(Date.now()-lastWikidataAt));
    if(wait)await new Promise(resolve=>setTimeout(resolve,wait));
    try{
      return await C.fetchJson(url,options);
    }catch(error){
      if(error.status===429||error.status===503){
        wikidataCooldownUntil=Date.now()+retrySeconds(error.retryAfter,120)*1000;
      }
      throw error;
    }finally{
      lastWikidataAt=Date.now();
    }
  });
  wikidataQueue=task.catch(()=>undefined);
  return task;
}

const SONG_RECORDING_CLASSES=new Set(['Q7302866','Q55850593','Q55850643']);
const SONG_WORK='Q105543609',ALBUM='Q482994',GROUP='Q2088357',MUSICIAN='Q639669',HUMAN='Q5';
function values(e,p){return (e?.claims?.[p]||[]).map(x=>x?.mainsnak?.datavalue?.value).filter(x=>x!==undefined);}
function qid(v){return v&&typeof v==='object'?v.id:null;}
function val(v){return v&&typeof v==='object'?v.value||'':'';}
function descArtist(desc){
  const patterns=[
    /\b(?:performed|sung|recorded)\s+by\s+(.+?)(?:[;,]|$)/i,
    /\b(?:(?:vocal|audio|music)\s+)?track\s+by\s+(.+?)(?:[;,]|$)/i,
    /\b(?:recording|song|single|album)\s+by\s+(.+?)(?:[;,]|$)/i,
    /(?:من أداء|بصوت|غناء|أغنية لـ|مسار لـ)\s+(.+?)(?:[،؛,]|$)/,
  ];
  for(const re of patterns){
    const match=String(desc||'').match(re);
    if(match)return match[1].trim();
  }
  return '';
}
function classify(e){
  const cls=values(e,P.INSTANCE).map(qid);
  if(values(e,P.RECORDING).length||cls.some(id=>SONG_RECORDING_CLASSES.has(id)))return 'song';
  if(values(e,P.GROUP).length||cls.includes(ALBUM))return 'album';
  if(values(e,P.ARTIST).length||cls.includes(GROUP)||cls.includes(MUSICIAN))return 'artist';
  if(values(e,P.WORK).length||cls.includes(SONG_WORK))return 'work';
  if(cls.includes(HUMAN)&&values(e,'P106').length){
    const d=C.fold(val(e.descriptions?.en)||val(e.descriptions?.ar));
    if(/\b(singer|musician|rapper|composer|songwriter|مطرب|مغني|ملحن|موسيقار)\b/.test(d))return 'artist';
  }
  return null;
}
function toItem(row,e,performers={}){
  const kind=classify(e);if(!kind)return null;
  const title=row.label||val(e.labels?.en)||val(e.labels?.ar)||'';
  const description=val(e.descriptions?.en)||val(e.descriptions?.ar);
  const performerId=values(e,P.PERFORMER).map(x=>x?.id).find(Boolean)||null;
  const performer=performerId ? performers[performerId] : null;
  const performerName=val(performer?.labels?.en)||val(performer?.labels?.ar)||'';
  const artistName=performerName||descArtist(description);
  const aliases=Object.values(e.aliases||{}).flatMap(x=>(x||[]).map(y=>y.value).filter(Boolean));
  const id=e.id||row.id;
  const mbid=kind==='song'?values(e,P.RECORDING)[0]:kind==='album'?values(e,P.GROUP)[0]:kind==='artist'?values(e,P.ARTIST)[0]:values(e,P.WORK)[0];
  const year=values(e,P.DATE)[0]?.time?.replace(/^\+/,'').slice(0,4);
  const sourceUrl='https://www.wikidata.org/wiki/'+id;
  if(kind==='work')return {
    kind:'work',item_type:'work',source:'wikidata',sourceLabel:'Wikidata',
    external_id:id,title,artistName,sub:artistName,year,image:null,aliases,
    artistId:performerId,artistSource:'wikidata',musicbrainzId:mbid||null,
    sourceUrl,url:sourceUrl,refKey:null,score:0
  };
  const item=C.makeItem(kind,'wikidata',id,title,artistName,{
    // Commons artwork may have mixed licenses; don't display it without a verified per-file license.
    image:null,year,aliases,sourceUrl,artistId:performerId,artistSource:'wikidata'
  });
  if(item){item.wikidataDescription=description;item.musicbrainzId=mbid||null;item.aliases=aliases;}
  return item;
}
async function searchLang(query,lang,limit){
  const u=new URL('https://www.wikidata.org/w/api.php');
  for(const [k,v] of Object.entries({action:'wbsearchentities',search:query,language:lang,uselang:lang,format:'json',maxlag:'5',limit:Math.min(15,limit)}))u.searchParams.set(k,String(v));
  const d=await wikidataJson(u,{ttl:120000,timeoutMs:6000});
  return d.search||[];
}
function searchTerms(query,kind){
  const raw=String(query||'').trim();
  if(kind==='artist')return [raw].filter(x=>x.length>=2);
  const words=raw.split(/\s+/).filter(Boolean);
  if(words.length<2)return [raw].filter(x=>x.length>=2);
  let split;
  if(C.hasArabic(raw))split=Math.ceil(words.length/2);
  else if(words[0].toLowerCase()==='the'&&words.length>=4)split=2;
  else if(words.length>=6)split=1;
  else split=Math.floor(words.length/2);
  const first=words.slice(0,split).join(' ');
  const second=words.slice(split).join(' ');
  const title=C.hasArabic(raw)?first:second;
  const artist=C.hasArabic(raw)?second:first;
  const normalizedTitle=C.fold(title);
  const normalizationChangesLetters=title.toLocaleLowerCase()!==normalizedTitle;
  const third=normalizationChangesLetters?normalizedTitle:artist;
  return [...new Set([raw,title,third].filter(x=>x.length>=2))].slice(0,3);
}

async function search(query,kind,{limit=15}={}){
  const primary=C.hasArabic(query)?'ar':'en';
  const secondary=primary==='ar'?'en':'ar';
  const terms=searchTerms(query,kind);
  const found=new Map();let unavailable=null;
  for(const term of terms.slice(0,3)){
    try{
      for(const row of await searchLang(term,primary,limit))found.set(row.id,row);
    }catch(error){unavailable=error;break;}
  }
  if(found.size<4){
    try{
      for(const row of await searchLang(String(query),secondary,limit))found.set(row.id,row);
    }catch(error){unavailable=unavailable||error;}
  }
  if(!found.size&&unavailable)throw unavailable;
  // wbgetentities accepts up to 50 IDs. Keep title-segment matches instead of
  // dropping them after the first broad artist+title and artist-only searches.
  const rows=[...found.values()].slice(0,50);
  if(!rows.length)return [];
  const ids=rows.map(row=>row.id);
  const u=new URL('https://www.wikidata.org/w/api.php');
  for(const [key,value] of Object.entries({
    action:'wbgetentities',ids:ids.join('|'),
    props:'labels|descriptions|aliases|claims',languages:'en|ar',
    format:'json',maxlag:'5'
  }))u.searchParams.set(key,value);
  const data=await wikidataJson(u,{ttl:120000,timeoutMs:6500});
  const entities=data.entities||{};
  const performerIds=[...new Set(rows.flatMap(row=>
    values(entities[row.id]||{},P.PERFORMER).map(qid).filter(Boolean)
  ))].filter(id=>!entities[id]).slice(0,25);
  let performerEntities={};
  if(performerIds.length){
    try{
      const performerUrl=new URL('https://www.wikidata.org/w/api.php');
      for(const [key,value] of Object.entries({
        action:'wbgetentities',ids:performerIds.join('|'),props:'labels',
        languages:'en|ar',format:'json',maxlag:'5'
      }))performerUrl.searchParams.set(key,value);
      const performerData=await wikidataJson(performerUrl,{ttl:120000,timeoutMs:6000});
      performerEntities=performerData.entities||{};
    }catch(error){
      console.warn('Wikidata performer labels unavailable',error?.message||error);
    }
  }
  return rows.map(row=>toItem(row,entities[row.id]||{},performerEntities))
    .filter(item=>item&&(!kind||item.kind===kind||(kind==='song'&&item.kind==='work')));
}
async function lookup(id){
  const u=new URL('https://www.wikidata.org/w/api.php');
  for(const [key,value] of Object.entries({
    action:'wbgetentities',ids:String(id),props:'labels|descriptions|aliases|claims',
    languages:'en|ar',format:'json',maxlag:'5'
  }))u.searchParams.set(key,value);
  const data=await wikidataJson(u,{ttl:300000,timeoutMs:6500});
  return data.entities?.[String(id)]||null;
}

async function toItemWithPerformers(row,entity){
  const ids=[...new Set(values(entity,P.PERFORMER).map(qid).filter(Boolean))].slice(0,25);
  let performerEntities={};
  if(ids.length){
    const u=new URL('https://www.wikidata.org/w/api.php');
    for(const [key,value] of Object.entries({
      action:'wbgetentities',ids:ids.join('|'),props:'labels',
      languages:'en|ar',format:'json',maxlag:'5'
    }))u.searchParams.set(key,value);
    const data=await wikidataJson(u,{ttl:300000,timeoutMs:6500});
    performerEntities=data.entities||{};
  }
  return toItem(row,entity,performerEntities);
}
async function byMusicBrainz(id,kind){
  const p={song:P.RECORDING,album:P.GROUP,artist:P.ARTIST}[kind];if(!p)return null;
  const sparql='SELECT ?item WHERE { ?item wdt:'+p+' "'+String(id).replace(/[^a-f0-9-]/gi,'')+'" . } LIMIT 1';
  const u=new URL('https://query.wikidata.org/sparql');u.searchParams.set('query',sparql);u.searchParams.set('format','json');
  const d=await C.fetchJson(u,{headers:{Accept:'application/sparql-results+json'},ttl:300000,timeoutMs:6500});
  const qid=d.results?.bindings?.[0]?.item?.value?.split('/').pop();
  if(!qid)return null;
  const entity=await lookup(qid);
  return entity?toItemWithPerformers({id:qid,label:val(entity.labels?.en)||val(entity.labels?.ar)},entity):null;
}
module.exports={search,lookup,byMusicBrainz,classify,toItem,toItemWithPerformers,searchTerms};
