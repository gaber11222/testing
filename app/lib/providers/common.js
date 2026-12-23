'use strict';

// Coalesce identical in-flight requests for the current operation only.
// No search response is retained between requests or written to persistent storage.
const inflight = new Map();

function fold(value) {
  return String(value || '')
    .normalize('NFKD')
    .replace(/[\u0300-\u036f\u064b-\u065f\u0670\u0640]/g, '')
    .replace(/[أإآٱ]/g, 'ا').replace(/[ىی]/g, 'ي').replace(/[ؤ]/g, 'و')
    .replace(/[ئ]/g, 'ي').replace(/[ة]/g, 'ه').replace(/[ک]/g, 'ك')
    .toLocaleLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ').trim().replace(/\s+/g, ' ');
}

function tokens(value) { return fold(value).split(' ').filter((x) => x.length > 1); }
function hasArabic(value) { return /[\u0600-\u06ff]/.test(String(value || '')); }

function variantTags(value) {
  const s = fold(value);
  const defs = [
    ['live', /\blive\b|مباشر|حي(?:ه)?/],
    ['remix', /\bremix(?:ed)?\b|ريمكس|ريميكس/],
    ['cover', /\bcover\b|كوفر/],
    ['dj-edit', /\bdj[ -]?edit\b|\bdisc jockey edit\b/],
    ['mashup', /\bmash[ -]?up\b/],
    ['acoustic', /\bacoustic\b/],
    ['demo', /\bdemo\b/],
    ['instrumental', /\binstrumental\b/],
    ['radio-edit', /\bradio edit\b/],
    ['remaster', /\bremaster(?:ed)?\b/],
    ['karaoke', /\bkaraoke\b/],
  ];
  return defs.filter(([, re]) => re.test(s)).map(([name]) => name);
}

function editDistanceOne(a,b) {
  if(a===b) return true;
  if(Math.abs(a.length-b.length)>1 || Math.min(a.length,b.length)<4) return false;
  let i=0,j=0,e=0;
  while(i<a.length && j<b.length){
    if(a[i]===b[j]){i++;j++;continue;}
    if(++e>1)return false;
    if(a.length>b.length)i++; else if(b.length>a.length)j++; else {i++;j++;}
  }
  return e + (i<a.length || j<b.length ? 1:0) <= 1;
}

function overlap(a,b) {
  const aa=tokens(a), bb=tokens(b);
  if(!aa.length || !bb.length)return 0;
  let n=0;
  for(const x of aa){
    if(bb.includes(x)) n++;
    else if(bb.some(y=>y.startsWith(x)||x.startsWith(y))) n+=.75;
    else if(bb.some(y=>editDistanceOne(x,y))) n+=.4;
  }
  return n/Math.max(aa.length,bb.length);
}

function sourceLabel(source) {
  return ({itunes:'Apple Music',musicbrainz:'MusicBrainz',audius:'Audius',wikidata:'Wikidata',internet_archive:'Internet Archive'})[source] || source;
}

async function fetchJson(url, options={}) {
  const key=String(url);
  if(inflight.has(key)) return inflight.get(key);
  const pending=(async()=>{
    const controller=new AbortController();
    const timer=setTimeout(()=>controller.abort(),options.timeoutMs ?? 7000);
    let response;
    try{
      response=await fetch(key,{
        headers:{
          Accept:options.accept || 'application/json',
          'User-Agent':'FIELDER/1.0 (+https://github.com/gaber11222/testing)',
          ...(options.headers || {}),
        },
        signal:controller.signal,
      });
    }catch(error){
      const e=new Error(error?.name==='AbortError'?'Request timed out':(error?.message || 'Network error'));
      e.code=error?.name==='AbortError'?'TIMEOUT':'NETWORK';
      throw e;
    }finally{clearTimeout(timer);}
    if(!response.ok){
      const e=new Error('HTTP '+response.status);e.status=response.status;
      e.retryAfter=response.headers.get('Retry-After');throw e;
    }
    return response.json();
  })();
  inflight.set(key,pending);
  try{return await pending;}finally{inflight.delete(key);}
}

function artwork(url) {
  if(!url)return null;
  try{
    const u=new URL(url);
    if(u.protocol!=='https:')return null;
    if(/(^|\.)mzstatic\.com$/i.test(u.hostname)){
      u.pathname=u.pathname
        .replace(/\/\d{2,4}x\d{2,4}bb(?=\.|$)/i,'/600x600bb')
        .replace(/\/\d{2,4}x\d{2,4}(-\d+)(?=\.|$)/i,'/600x600$1');
    }
    return u.toString();
  }catch{return null;}
}

function makeItem(kind,source,id,title,artist,extra={}) {
  if(!id || !title)return null;
  const external_id=String(id);
  const query=new URLSearchParams({title:String(title)});
  if(artist)query.set('artist',String(artist));
  if(extra.year)query.set('year',String(extra.year).slice(0,4));
  if(extra.duration)query.set('duration',String(Math.round(extra.duration)));
  return {
    kind,item_type:kind,source,sourceLabel:sourceLabel(source),external_id,
    title:String(title),artistName:String(artist || ''),sub:String(artist || ''),
    image:artwork(extra.image),year:extra.year ? String(extra.year).slice(0,4):null,
    duration:extra.duration ? Number(extra.duration):null,
    isrc:extra.isrc || null, artistId:extra.artistId || null,
    artistSource:extra.artistSource || source,
    artistUrl:extra.artistId ? '/catalog/artist/'+(extra.artistSource || source)+'/'+encodeURIComponent(extra.artistId)+'?title='+encodeURIComponent(artist || '') : null,
    sourceUrl:extra.sourceUrl || null, aliases:extra.aliases || [],
    musicbrainzId:extra.musicbrainzId || null,
    refKey:kind+':'+source+':'+external_id,
    url:'/catalog/'+kind+'/'+source+'/'+encodeURIComponent(external_id)+'?'+query.toString(),
    variants:variantTags(title), score:0,
  };
}

function score(item,query) {
  const q=fold(query), title=fold(item.title), artist=fold(item.artistName || item.sub);
  const qt=tokens(q);
  const aliasList=Array.isArray(item.aliases)?item.aliases:[];
  const aliasText=aliasList.map(fold).filter(Boolean).join(' ');
  const titleAndAliases=(title+' '+aliasText).trim();
  let n=0;
  if(title===q)n+=180; else if(title.startsWith(q))n+=130; else if(title.includes(q))n+=90;
  if(aliasList.some(alias=>fold(alias)===q))n+=145;
  n+=75*overlap(q,aliasText);
  if(artist===q)n+=170; else if(artist.startsWith(q))n+=115; else if(artist.includes(q))n+=80;
  n+=85*overlap(q,titleAndAliases)+100*overlap(q,artist);
  for(let i=1;i<qt.length;i++){
    const l=qt.slice(0,i).join(' '),r=qt.slice(i).join(' ');
    n=Math.max(n,80*overlap(l,titleAndAliases)+115*overlap(r,artist),80*overlap(r,titleAndAliases)+115*overlap(l,artist));
  }
  const qv=variantTags(query), iv=variantTags(item.title);
  for(const v of iv) if(!qv.includes(v)) n-=30;
  if(qt.length>1 && overlap(q,artist)<.18 && overlap(q,titleAndAliases)>.72)n-=80;
  n+=({itunes:16,musicbrainz:14,wikidata:12,audius:1,internet_archive:-30})[item.source] || 0;
  return Math.round(n);
}

function sameRecording(a,b) {
  if(a.kind!=='song'||b.kind!=='song')return false;
  if(a.isrc&&b.isrc&&a.isrc===b.isrc)return true;
  if(a.musicbrainzId&&b.external_id===a.musicbrainzId)return true;
  if(b.musicbrainzId&&a.external_id===b.musicbrainzId)return true;
  if(fold(a.title)!==fold(b.title) || fold(a.artistName)!==fold(b.artistName))return false;
  if(variantTags(a.title).join('|')!==variantTags(b.title).join('|'))return false;
  return a.duration&&b.duration&&Math.abs(a.duration-b.duration)<=2;
}
function sameAlbum(a,b) {
  if(a.kind!=='album'||b.kind!=='album')return false;
  if(a.musicbrainzId&&a.musicbrainzId===b.external_id)return true;
  if(b.musicbrainzId&&b.musicbrainzId===a.external_id)return true;
  return fold(a.title)===fold(b.title) && fold(a.artistName)===fold(b.artistName) &&
    a.year&&b.year&&String(a.year).slice(0,4)===String(b.year).slice(0,4);
}
function sameArtist(a,b) {
  if(a.kind!=='artist'||b.kind!=='artist')return false;
  if(a.musicbrainzId&&a.musicbrainzId===b.external_id)return true;
  if(b.musicbrainzId&&b.musicbrainzId===a.external_id)return true;
  // Two artists can share the same display name. Without a verified external
  // identifier, keep them separate rather than merging on the name alone.
  return false;
}

function merge(items,query) {
  const rows=items.map(x=>({...x,score:score(x,query)}));
  const artistProfiles=rows.filter(x=>x.kind==='artist'&&x.external_id&&x.source);
  // Resolve a song/album's displayed artist to a real artist entity only
  // when the credited name matches that profile or one of its supplied aliases.
  for(const row of rows){
    if(!['song','album'].includes(row.kind)||row.artistUrl||!row.artistName)continue;
    const credited=fold(row.artistName);
    const profile=artistProfiles.find(candidate=>
      fold(candidate.title)===credited ||
      (candidate.aliases||[]).some(alias=>fold(alias)===credited)
    );
    if(profile){
      row.artistId=profile.external_id;
      row.artistSource=profile.source;
      row.artistUrl='/catalog/artist/'+profile.source+'/'+encodeURIComponent(profile.external_id)+
        '?title='+encodeURIComponent(profile.title||row.artistName);
    }
  }
  const artistAnchors=rows.filter(x=>x.kind==='artist')
    .map(x=>({name:fold(x.title),aliases:(x.aliases||[]).map(fold),match:Math.max(overlap(query,x.title),...((x.aliases||[]).map(alias=>overlap(query,alias))))}))
    .filter(x=>x.name&&x.match>=0.38)
    .sort((a,b)=>b.match-a.match);
  const anchor=artistAnchors[0]||null;
  if(anchor){
    for(const row of rows){
      if(row.kind!=='song'||!row.artistName)continue;
      const credited=fold(row.artistName);
      const exact=credited===anchor.name||anchor.aliases.includes(credited);
      const related=Math.max(overlap(anchor.name,credited),...anchor.aliases.map(alias=>overlap(alias,credited)));
      if(exact||related>=0.75)row.score+=65;
      else row.score-=105;
    }
  }
  rows.sort((a,b)=>b.score-a.score);
  const output=[], ids=new Set();
  for(const item of rows){
    const key=item.kind+':'+item.source+':'+item.external_id;
    if(ids.has(key))continue;
    ids.add(key);
    const match=output.find(x=>sameRecording(x,item)||sameAlbum(x,item)||sameArtist(x,item));
    if(!match)output.push({...item,sources:[item.sourceLabel]});
    else {
      match.sources=[...new Set([...(match.sources||[]),item.sourceLabel])];
      if(!match.image&&item.image)match.image=item.image;
      if(!match.sourceUrl&&item.sourceUrl)match.sourceUrl=item.sourceUrl;
    }
  }
  return output.sort((a,b)=>b.score-a.score);
}

module.exports={fold,tokens,hasArabic,variantTags,sourceLabel,fetchJson,artwork,makeItem,score,merge};
