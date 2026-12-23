'use strict';
const C=require('./common');
function api(path,params={}){const u=new URL('https://api.audius.co/v1/'+path);for(const [k,v] of Object.entries(params))u.searchParams.set(k,String(v));return u;}
async function search(query,kind,{limit=25}={}){
  if(kind==='song'){
    const d=await C.fetchJson(api('tracks/search',{query,limit:Math.min(30,limit),app_name:'FIELDER'}),{ttl:60000,timeoutMs:6500});
    return (d.data||[]).map(x=>C.makeItem('song','audius',x.id,x.title,x.user?.name||x.user?.handle,{
      image:x.artwork?.['480x480']||x.artwork?.['150x150'],year:x.release_date,
      duration:x.duration,artistId:x.user?.id,artistSource:'audius',
      sourceUrl:x.permalink&&x.user?.handle?'https://audius.co/'+x.user.handle+'/'+String(x.permalink).split('/').pop():null,
    })).filter(Boolean);
  }
  if(kind==='artist'){
    const d=await C.fetchJson(api('users/search',{query,limit:Math.min(20,limit),app_name:'FIELDER'}),{ttl:60000,timeoutMs:6500});
    return (d.data||[]).map(x=>C.makeItem('artist','audius',x.id,x.name||x.handle,'',{
      image:x.profile_picture?.['480x480']||x.profile_picture?.['150x150'],
      sourceUrl:x.handle?'https://audius.co/'+x.handle:null,
    })).filter(Boolean);
  }
  return [];
}
async function lookup(id,kind){
  const path=kind==='song'?'tracks':kind==='artist'?'users':null;if(!path)throw new Error('Unsupported Audius record');
  const d=await C.fetchJson(api(path+'/'+encodeURIComponent(id),{app_name:'FIELDER'}),{ttl:300000,timeoutMs:6500});
  return Array.isArray(d.data)?d.data[0]||null:d.data||null;
}
module.exports={search,lookup};
