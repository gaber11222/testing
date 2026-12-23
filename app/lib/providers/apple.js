'use strict';
const C=require('./common');

let appleQueue=Promise.resolve();
let lastAppleRequestAt=0;
let appleCooldownUntil=0;

function retryDelaySeconds(value, fallback=60){
  const raw=String(value||'').trim();
  if(/^\d+(\.\d+)?$/.test(raw))return Math.max(1,Math.min(1800,Number(raw)));
  const date=Date.parse(raw);
  if(Number.isFinite(date))return Math.max(1,Math.min(1800,(date-Date.now())/1000));
  return fallback;
}

async function appleJson(url,options={}){
  const task=appleQueue.then(async()=>{
    if(Date.now()<appleCooldownUntil){
      const error=new Error('Apple Search is temporarily rate limited');
      error.status=429;
      error.retryAfter=String(Math.ceil((appleCooldownUntil-Date.now())/1000));
      throw error;
    }
    const wait=Math.max(0,3100-(Date.now()-lastAppleRequestAt));
    if(wait)await new Promise(resolve=>setTimeout(resolve,wait));
    try{
      return await C.fetchJson(url,options);
    }catch(error){
      if(error.status===429||error.status===503){
        const seconds=retryDelaySeconds(error.retryAfter,60);
        appleCooldownUntil=Date.now()+seconds*1000;
      }
      throw error;
    }finally{
      lastAppleRequestAt=Date.now();
    }
  });
  appleQueue=task.catch(()=>undefined);
  return task;
}

function mapRow(row,kind){
  if(kind==='song')return C.makeItem(kind,'itunes',row.trackId,row.trackName,row.artistName,{
    image:row.artworkUrl100,year:row.releaseDate,duration:row.trackTimeMillis?row.trackTimeMillis/1000:null,
    artistId:row.artistId,artistSource:'itunes',sourceUrl:row.trackViewUrl,
    albumTitle:row.collectionName,albumId:row.collectionId,
  });
  if(kind==='album')return C.makeItem(kind,'itunes',row.collectionId,row.collectionName,row.artistName,{
    image:row.artworkUrl100,year:row.releaseDate,artistId:row.artistId,artistSource:'itunes',
    sourceUrl:row.collectionViewUrl,
  });
  return C.makeItem(kind,'itunes',row.artistId,row.artistName,'',{
    image:row.artworkUrl100,sourceUrl:row.artistViewUrl,
  });
}

async function search(query,kind,{country='eg',limit=50}={}){
  const entity={song:'song',album:'album',artist:'musicArtist'}[kind];
  if(!entity)return [];
  const u=new URL('https://itunes.apple.com/search');
  u.searchParams.set('term',query);u.searchParams.set('country',country);
  u.searchParams.set('media','music');u.searchParams.set('entity',entity);
  u.searchParams.set('limit',String(Math.min(50,Math.max(1,limit))));
  const data=await appleJson(u,{ttl:60000,timeoutMs:6500});
  return (data.results||[]).map(x=>mapRow(x,kind)).filter(Boolean);
}

async function searchAll(query,{country='eg',limit=50}={}){
  const u=new URL('https://itunes.apple.com/search');
  u.searchParams.set('term',query);u.searchParams.set('country',country);
  u.searchParams.set('media','music');u.searchParams.set('entity','song');
  u.searchParams.set('limit',String(Math.min(50,Math.max(1,limit))));
  const data=await appleJson(u,{ttl:60000,timeoutMs:6500});
  const songs=[],albums=new Map(),artists=new Map();
  for(const row of data.results||[]){
    const song=mapRow(row,'song');if(song)songs.push(song);
    if(row.collectionId&&!albums.has(String(row.collectionId))){
      const item=C.makeItem('album','itunes',row.collectionId,row.collectionName,row.artistName,{
        image:row.artworkUrl100,year:row.releaseDate,artistId:row.artistId,artistSource:'itunes',sourceUrl:row.collectionViewUrl
      });
      if(item)albums.set(String(row.collectionId),item);
    }
    if(row.artistId&&!artists.has(String(row.artistId))){
      const item=C.makeItem('artist','itunes',row.artistId,row.artistName,'',{
        image:null,sourceUrl:row.artistViewUrl
      });
      if(item)artists.set(String(row.artistId),item);
    }
  }
  return songs.concat([...albums.values()],[...artists.values()]);
}

async function lookup(id,kind,{country='eg'}={}){
  const u=new URL('https://itunes.apple.com/lookup');
  u.searchParams.set('id',String(id));u.searchParams.set('country',country);
  if(kind==='album'){u.searchParams.set('entity','song');u.searchParams.set('limit','200');}
  if(kind==='artist'){u.searchParams.set('entity','album');u.searchParams.set('limit','200');}
  const data=await appleJson(u,{ttl:300000,timeoutMs:6500});
  const rows=data.results||[];
  const item=rows.find(x=>kind==='song'?x.wrapperType==='track'&&x.kind==='song':kind==='album'?x.wrapperType==='collection':x.wrapperType==='artist')||null;
  if(item&&kind==='album')item.tracks=rows.filter(x=>x.wrapperType==='track'&&x.kind==='song');
  if(item&&kind==='artist')item.albums=rows.filter(x=>x.wrapperType==='collection');
  return item;
}
async function lookupUPC(upc){
  if(!/^\d{12,14}$/.test(String(upc)))throw new Error('Invalid UPC');
  const u=new URL('https://itunes.apple.com/lookup');
  u.searchParams.set('upc',String(upc));u.searchParams.set('entity','song');u.searchParams.set('country','eg');
  const data=await appleJson(u,{ttl:300000,timeoutMs:6500});
  const rows=data.results||[],item=rows.find(x=>x.wrapperType==='collection')||null;
  if(item)item.tracks=rows.filter(x=>x.wrapperType==='track'&&x.kind==='song');
  return item;
}
function strictMatch(rows,ctx){
  const title=C.fold(ctx.title),artist=C.fold(ctx.artist),variants=C.variantTags(ctx.title).join('|');
  return rows.find(x=>{
    const t=C.fold(x.title),a=C.fold(x.artistName);
    return (t===title||t.includes(title)||title.includes(t))&&
      (!artist||a===artist)&&C.variantTags(x.title).join('|')===variants;
  })||null;
}
module.exports={search,searchAll,lookup,lookupUPC,strictMatch};
