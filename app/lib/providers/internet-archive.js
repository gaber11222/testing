'use strict';
const C=require('./common');
function typeLabel(s){
  const v=String(s||'').toLowerCase();
  if(/\blive\b|\bconcert\b|\bperformance\b|حفل|مباشر/.test(v))return 'Live archive';
  if(/\balbum\b|\bfull album\b/.test(v))return 'Album archive';
  if(/\binterview\b|\bradio\b|\bbroadcast\b|\bpodcast\b/.test(v))return 'Broadcast archive';
  return 'Audio archive';
}
async function search(query,{limit=8}={}){
  const safe=String(query||'').replace(/[^\p{L}\p{N}\s'-]/gu,' ').replace(/\s+/g,' ').trim();
  const u=new URL('https://archive.org/advancedsearch.php');
  u.searchParams.set('q','mediatype:audio AND (title:("'+safe+'") OR creator:("'+safe+'"))');
  ['identifier','title','creator','year','description'].forEach(x=>u.searchParams.append('fl[]',x));
  u.searchParams.set('rows',String(Math.min(10,limit)));u.searchParams.set('page','1');u.searchParams.set('output','json');
  const d=await C.fetchJson(u,{ttl:90000,timeoutMs:6000});
  return (d.response?.docs||[]).filter(x=>x.identifier&&x.title).map(x=>{
    const url='https://archive.org/details/'+encodeURIComponent(x.identifier);
    return {kind:'archive',item_type:'archive',source:'internet_archive',sourceLabel:'Internet Archive',
      external_id:x.identifier,title:x.title,artistName:x.creator||'',sub:x.creator||'',year:x.year||null,
      archiveType:typeLabel(String(x.title)+' '+String(x.description||'')),image:null,sourceUrl:url,url,refKey:null,score:0};
  });
}
module.exports={search};
