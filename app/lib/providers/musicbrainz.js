'use strict';
const C=require('./common');
let queue=Promise.resolve(),last=0,circuitUntil=0,circuitMessage='';
function q(s){return '"'+String(s||'').replace(/["\\]/g,' ').trim()+'"';}
function buildQuery(query,kind){
  const field=kind==='song'?'recording':kind==='album'?'releasegroup':'artist';
  const words=String(query).trim().split(/\s+/).filter(Boolean);
  const parts=[field+':'+q(query),'alias:'+q(query)];
  if(kind!=='artist')parts.push('artistname:'+q(query));
  if(kind!=='artist'&&words.length>1&&words.length<=6){
    for(let i=1;i<words.length;i++){
      const left=words.slice(0,i).join(' '),right=words.slice(i).join(' ');
      parts.push('('+field+':'+q(left)+' AND artistname:'+q(right)+')');
      parts.push('('+field+':'+q(right)+' AND artistname:'+q(left)+')');
    }
  }
  return parts.map(x=>'('+x+')').join(' OR ');
}
async function request(url){
  if(Date.now()<circuitUntil){const e=new Error(circuitMessage||'MusicBrainz cooling down');e.code='CIRCUIT_OPEN';e.status=503;throw e;}
  const task=queue.then(async()=>{
    const wait=Math.max(0,1150-(Date.now()-last));if(wait)await new Promise(r=>setTimeout(r,wait));
    try{
      return await C.fetchJson(url,{headers:{'User-Agent':'FIELDER/1.0 (+https://github.com/gaber11222/testing)'},ttl:600000,timeoutMs:7500});
    }catch(error){
      circuitMessage='MusicBrainz HTTP '+(error.status||error.code||'error');
      if([403,429,500,502,503,504].includes(error.status)){
        const seconds=Number(error.retryAfter)||600;
        circuitUntil=Date.now()+Math.min(1800,Math.max(120,seconds))*1000;
      }
      throw error;
    }finally{last=Date.now();}
  });
  queue=task.catch(()=>undefined);
  return task;
}
function artistCredit(row){
  const a=row['artist-credit']||[];
  return {name:row['artist-credit-phrase']||a.map(x=>x.name||x.artist?.name||'').filter(Boolean).join(', '),
    first:a.find(x=>x.artist)?.artist||null};
}
function song(row){
  const credit=artistCredit(row),rel=row.releases?.[0]||null;
  return C.makeItem('song','musicbrainz',row.id,row.title,credit.name,{
    year:row['first-release-date']||rel?.date,
    duration:row.length?Math.round(row.length/1000):null,
    isrc:row.isrcs?.[0],artistId:credit.first?.id,artistSource:'musicbrainz',
    sourceUrl:'https://musicbrainz.org/recording/'+row.id,
  });
}
function album(row){
  const credit=artistCredit(row);
  return C.makeItem('album','musicbrainz',row.id,row.title,credit.name,{
    year:row['first-release-date'],artistId:credit.first?.id,artistSource:'musicbrainz',
    sourceUrl:'https://musicbrainz.org/release-group/'+row.id,
  });
}
function artist(row){return C.makeItem('artist','musicbrainz',row.id,row.name,'',{sourceUrl:'https://musicbrainz.org/artist/'+row.id});}
async function search(query,kind,{limit=40}={}){
  const resource={song:'recording',album:'release-group',artist:'artist'}[kind];if(!resource)return [];
  const u=new URL('https://musicbrainz.org/ws/2/'+resource);
  u.searchParams.set('query',buildQuery(query,kind));u.searchParams.set('fmt','json');
  u.searchParams.set('limit',String(Math.min(50,Math.max(1,limit))));
  if(kind==='song')u.searchParams.set('inc','artists+releases+isrcs');
  if(kind==='album')u.searchParams.set('inc','artists');
  const d=await request(u),rows=kind==='song'?d.recordings||[]:kind==='album'?d['release-groups']||[]:d.artists||[];
  return rows.map(kind==='song'?song:kind==='album'?album:artist).filter(Boolean);
}
async function lookup(id,kind){
  const resource={song:'recording',album:'release-group',artist:'artist'}[kind];if(!resource)throw new Error('Unsupported MusicBrainz entity');
  const u=new URL('https://musicbrainz.org/ws/2/'+resource+'/'+encodeURIComponent(id));
  u.searchParams.set('fmt','json');
  if(kind==='song')u.searchParams.set('inc','artists+releases+isrcs');
  if(kind==='album')u.searchParams.set('inc','artists+releases');
  return request(u);
}
function status(){return Date.now()<circuitUntil?{state:'cooldown',retryAt:new Date(circuitUntil).toISOString(),message:circuitMessage}:{state:'ready'};}
module.exports={search,lookup,status};
