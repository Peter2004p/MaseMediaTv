interface Env { TMDB_API_KEY?: string; }
type Result={id:string;title:string;kind:"movie"|"series";year?:string;overview?:string;poster?:string;source:"tmdb"|"tvmaze"|"wikidata"};
const json=(body:unknown,status=200)=>Response.json(body,{status,headers:{"Cache-Control":"no-store, no-cache, must-revalidate","Pragma":"no-cache"}});
const clean=(v:unknown)=>String(v||"").replace(/<[^>]*>/g," ").replace(/\s+/g," ").trim().slice(0,900);
export const onRequestPost:PagesFunction<Env>=async({request,env})=>{
 let body:{query?:unknown};try{body=await request.json() as {query?:unknown}}catch{return json({error:"A search term is required."},400)}
 const q=String(body.query||"").trim().slice(0,100);if(q.length<2)return json({error:"Enter at least two characters."},400);
 try{
  if(env.TMDB_API_KEY){
   const url=new URL("https://api.themoviedb.org/3/search/multi");url.searchParams.set("query",q);url.searchParams.set("include_adult","false");url.searchParams.set("language","en-US");url.searchParams.set("page","1");
   const r=await fetch(url,{headers:{Authorization:"Bearer "+env.TMDB_API_KEY,Accept:"application/json"},cf:{cacheTtl:0,cacheEverything:false}});
   if(!r.ok)return json({error:"The external catalogue is temporarily unavailable."},502);
   const data=await r.json() as {results?:Array<Record<string,unknown>>};
   const results:Result[]=(data.results||[]).filter(x=>x.media_type==="movie"||x.media_type==="tv").slice(0,24).map(x=>({id:"tmdb-"+String(x.id),title:clean(x.title||x.name),kind:x.media_type==="tv"?"series":"movie",year:String(x.release_date||x.first_air_date||"").slice(0,4),overview:clean(x.overview),poster:x.poster_path?"https://image.tmdb.org/t/p/w500"+String(x.poster_path):"",source:"tmdb"}));
   return json({results});
  }
  const tvUrl=new URL("https://api.tvmaze.com/search/shows");tvUrl.searchParams.set("q",q);
  const wikiUrl=new URL("https://www.wikidata.org/w/api.php");wikiUrl.searchParams.set("action","wbsearchentities");wikiUrl.searchParams.set("search",q);wikiUrl.searchParams.set("language","en");wikiUrl.searchParams.set("format","json");wikiUrl.searchParams.set("type","item");wikiUrl.searchParams.set("limit","12");
  const [tvResponse,wikiResponse]=await Promise.all([
   fetch(tvUrl,{headers:{Accept:"application/json"},cf:{cacheTtl:0,cacheEverything:false}}),
   fetch(wikiUrl,{headers:{Accept:"application/json"},cf:{cacheTtl:0,cacheEverything:false}})
  ]);
  if(!tvResponse.ok&&!wikiResponse.ok)return json({error:"The external catalogues are temporarily unavailable."},502);
  const tvData=tvResponse.ok?await tvResponse.json() as Array<{show?:Record<string,unknown>}>:[];
  const wikiData=wikiResponse.ok?await wikiResponse.json() as {search?:Array<{id?:string;label?:string;description?:string}>}:{search:[]};
  const series:Result[]=tvData.slice(0,16).flatMap(entry=>{const s=entry.show;if(!s)return[];const img=s.image as {medium?:string}|null;return[{id:"tvmaze-"+String(s.id),title:clean(s.name),kind:"series" as const,year:String(s.premiered||"").slice(0,4),overview:clean(s.summary),poster:img?.medium||"",source:"tvmaze" as const}]});
  const movies:Result[]=(wikiData.search||[]).filter(item=>/\\b(film|movie)\\b/i.test(item.description||"")).slice(0,8).map(item=>({id:"wikidata-"+String(item.id),title:clean(item.label),kind:"movie" as const,year:(item.description||"").match(/\\b(?:18|19|20)\\d{2}\\b/)?.[0]||"",overview:clean(item.description),poster:"",source:"wikidata" as const}));
  const results=[...series,...movies].slice(0,24);
  return json({results,notice:"Catalogue information comes from external providers. Some titles may have limited descriptions or no poster."});
 }catch{return json({error:"The external catalogue could not be reached. Please try again."},502)}
};