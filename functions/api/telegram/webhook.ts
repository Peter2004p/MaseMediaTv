import {statelessReply} from "../../_shared/stateless-ai";
import type {StatelessAIEnv} from "../../_shared/stateless-ai";
interface Env extends StatelessAIEnv {
 TELEGRAM_BOT_TOKEN?:string;
 TELEGRAM_WEBHOOK_SECRET?:string;
 TELEGRAM_WEBAPP_URL?:string;
 TELEGRAM_MEDIA_VAULT_CHAT_ID?:string;
 MEDIA_VAULT?:KVNamespace;
}
type TgMedia={file_name?:string;mime_type?:string;file_size?:number};
type TgMessage={message_id?:number;chat?:{id?:number;type?:string};text?:string;caption?:string;video?:TgMedia;document?:TgMedia;audio?:TgMedia;animation?:TgMedia;photo?:unknown};
type TgCallback={id:string;data?:string;message?:TgMessage};
type TgUpdate={message?:TgMessage;channel_post?:TgMessage;callback_query?:TgCallback};
type VaultItem={chatId:number;messageId:number;title:string;episode:number|null;season:number|null;quality:string|null;language:string|null;sizeBytes:number|null;fileName:string|null;mediaType:string;caption:string;createdAt:number};
const json=(data:unknown,status=200)=>Response.json(data,{status,headers:{"Cache-Control":"no-store"}});
async function telegram(token:string,method:string,payload:Record<string,unknown>){
 const response=await fetch("https://api.telegram.org/bot"+token+"/"+method,{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(payload)});
 if(!response.ok)throw new Error("Telegram API unavailable");
 const data=await response.json() as {ok?:boolean;result?:unknown;error_code?:number;description?:string};
 if(data.ok!==true)throw new Error("Telegram API "+String(data.error_code||response.status)+": "+String(data.description||"request rejected").slice(0,240));
 return data.result;
}
function externalHttpsUrl(value:string):string|null{
 try{const url=new URL(value);if(url.protocol!=="https:"||url.username||url.password||url.hostname==="localhost"||url.hostname.endsWith(".localhost")||url.hostname.endsWith(".local"))return null;if(!url.hostname.includes(".")||/^\d+(\.\d+){3}$/.test(url.hostname)||url.hostname.startsWith("[")||url.hostname==="0.0.0.0")return null;return url.toString().slice(0,2000)}catch{return null}
}
function normalizeTitle(value:string){return value.toLowerCase().normalize("NFKD").replace(/\p{M}/gu,"").replace(/[^\p{L}\p{N}]+/gu," ").trim().replace(/\s+/g," ")}
function canonicalSeriesTitle(value:string){
 let title=normalizeTitle(value);
 title=title.replace(/^(?:(?:klandd|dramasubho|adrama)\s+)+/,"");
 const providers=["wetv","iqiyi","iq","netflix","nf","viu","viki","youku","mango tv","mango","tencent","disney plus","disney","prime video","amazon prime","ds"];
 let previous="";
 while(title!==previous){previous=title;for(const provider of providers){if(title.endsWith(" "+provider))title=title.slice(0,-provider.length-1).trim();}}
 title=title.replace(/\s+(?:19|20)\d{2}$/,"").trim();
 // Release filenames can prepend the franchise name to the actual series title.
 title=title.replace(/^the lord of the rings\s+(?=the rings of power\b)/,"");
 return title;
}
function displayTitle(value:string){return value.split(" ").map(word=>word?word[0].toUpperCase()+word.slice(1):word).join(" ")}
function titleToken(title:string){let h=2166136261;for(let i=0;i<title.length;i++){h^=title.charCodeAt(i);h=Math.imul(h,16777619)}return (h>>>0).toString(36)}
function encodeTitle(title:string){const bytes=new TextEncoder().encode(title);let binary="";for(const byte of bytes)binary+=String.fromCharCode(byte);return "v"+btoa(binary).replaceAll("+","-").replaceAll("/","_").replace(/=+$/,"")}
async function seriesCallback(env:Env,title:string){const encoded=encodeTitle(title);if(("series:"+encoded).length<=64)return "series:"+encoded;const id=titleToken(title);await env.MEDIA_VAULT!.put("series-token:"+id,title);return "series:"+id}
function episodeNumber(value:string){const seasonEpisode=value.match(/\bS\d{1,2}\s*E\s*0*(\d{1,4})\b/i);if(seasonEpisode)return Number(seasonEpisode[1]);const m=value.match(/\b(?:episode|ep|e)\s*[-:#]?\s*0*(\d{1,4})\b/i);return m?Number(m[1]):null}
function qualityLabel(value:string):string|null{
 const text=value.toLowerCase().replace(/[._-]+/g," ");
 const match=text.match(/\b(2160|1440|1080|720|540|480|360|240)\s*p\b|\b(4k|2k|uhd|fhd|hd|sd)\b/i);
 if(!match)return null;
 const raw=(match[1]||match[2]).toLowerCase();
 const labels:Record<string,string>={2160:"2160p (4K)",1440:"1440p",1080:"1080p",720:"720p",540:"540p",480:"480p",360:"360p",240:"240p","4k":"2160p (4K)","2k":"1440p",uhd:"2160p (4K)",fhd:"1080p",hd:"HD",sd:"SD"};
 return labels[raw]||null;
}
function parseVaultPost(message:TgMessage):VaultItem|null{
 const caption=String(message.caption||message.text||"").trim();
 if(!message.chat?.id||!message.message_id)return null;
 const media=message.video||message.document||message.audio||message.animation;
 const fileName=String(media?.file_name||"").trim()||null;
 const sourceText=[caption,fileName||""].filter(Boolean).join("\n");
 const first=caption.split(/\r?\n/).map(x=>x.trim()).find(Boolean)||fileName||"";
 const episode=episodeNumber(sourceText);
 const withoutExtension=first.replace(/\.[a-z0-9]{2,5}$/i,"");
 const cleaned=withoutExtension
  .replace(/\bS\d{1,2}\s*E\s*0*\d{1,4}\b/i," ")
  .replace(/\b(?:episode|ep|e)\s*[-:#]?\s*0*\d{1,4}\b/i," ")
  .replace(/\b(?:2160|1440|1080|720|540|480|360|240)\s*p\b|\b(?:4k|2k|uhd|fhd|hd|sd)\b/ig," ")
  .replace(/\b(?:480p|720p|1080p|2160p)\b/ig," ")
  .replace(/\b(?:x264|x265|h264|h265|hevc|av1|web[- ]?dl|webrip|bluray|brrip|hdr|10bit)\b/ig," ")
  .replace(/[|—–:]+$/,"").trim();
 const title=canonicalSeriesTitle(cleaned);
 if(title.length<2)return null;
 const mediaType=message.video?"video":message.document?"document":message.audio?"audio":message.animation?"animation":message.photo?"photo":"text";
 if(mediaType==="text")return null;
 const seasonMatch=sourceText.match(/\bS(\d{1,2})\s*E\s*\d{1,4}\b|\bseason\s*(\d{1,2})\b/i);
 const languageMatch=sourceText.match(/\b(english|multi(?:ple)?\s*sub(?:title)?s?|chinese|mandarin|korean|japanese|thai|vietnamese|indonesian|spanish|arabic)\b/i);
 return {chatId:message.chat.id,messageId:message.message_id,title,episode,season:seasonMatch?Number(seasonMatch[1]||seasonMatch[2]):null,quality:qualityLabel(sourceText),language:languageMatch?languageMatch[1].replace(/\s+/g," ").toLowerCase():null,sizeBytes:media?.file_size||null,fileName,mediaType,caption:caption.slice(0,1000),createdAt:Date.now()};
}
async function indexVaultPost(env:Env,message:TgMessage){
 const vault=env.MEDIA_VAULT;const configured=Number(env.TELEGRAM_MEDIA_VAULT_CHAT_ID);
 if(!vault||!configured||message.chat?.id!==configured)return false;
 const item=parseVaultPost(message);if(!item)return false;
 await vault.put("item:"+item.messageId,JSON.stringify(item));
 const key="title:"+item.title;const existing=await vault.get(key,"json") as number[]|null;
 const ids=Array.isArray(existing)?existing.filter(x=>Number.isInteger(x)):[];
 if(!ids.includes(item.messageId))ids.push(item.messageId);
 await vault.put(key,JSON.stringify(ids));
 await vault.put("series-token:"+titleToken(item.title),item.title);
 return true;
}
function distance(a:string,b:string){const prev=Array.from({length:b.length+1},(_,i)=>i);for(let i=1;i<=a.length;i++){let diagonal=prev[0];prev[0]=i;for(let j=1;j<=b.length;j++){const old=prev[j];prev[j]=Math.min(prev[j]+1,prev[j-1]+1,diagonal+(a[i-1]===b[j-1]?0:1));diagonal=old}}return prev[b.length]}
function similarity(a:string,b:string){if(a===b)return 1;if(a.includes(b)||b.includes(a))return Math.min(a.length,b.length)/Math.max(a.length,b.length)+0.18;const max=Math.max(a.length,b.length);return max?1-distance(a,b)/max:0}
function titleMatchScore(query:string,title:string){
 if(query===title)return 1;
 if(title.includes(query))return 0.9;
 const queryWords=query.split(" ").filter(Boolean);
 const titleWords=title.split(" ").filter(Boolean);
 if(!queryWords.length||!titleWords.length)return 0;
 const used=new Set<string>();
 const matched=queryWords.filter(word=>{
  const candidate=titleWords.find(value=>!used.has(value)&&(word===value||(word.length>=4&&value.length>=4&&distance(word,value)<=1)));
  if(candidate)used.add(candidate);
  return Boolean(candidate);
 });
 const coverage=matched.length/queryWords.length;
 const precision=matched.length/titleWords.length;
 return queryWords.length===1?Math.max(coverage*0.8+precision*0.2,similarity(query,title)*0.75):coverage*0.8+precision*0.2;
}
async function listTitleKeys(env:Env){
 const vault=env.MEDIA_VAULT;if(!vault)return [];
 const names:string[]=[];let cursor:string|undefined;
 do{
  const result=await vault.list({prefix:"title:",limit:1000,...(cursor?{cursor}:{})});
  names.push(...result.keys.map(x=>x.name));
  cursor=result.list_complete?undefined:result.cursor;
 }while(cursor);
 return [...new Set(names.map(name=>canonicalSeriesTitle(name.slice(6))).filter(Boolean))].sort();
}
async function searchTitles(env:Env,query:string){
 const normalized=normalizeTitle(query.replace(/\b(?:episode|ep|e)\s*[-:#]?\s*0*\d{1,4}\b/i,""));
 // Users often search by the franchise name, while the vault files are titled with the series name.
 const aliases:Record<string,string>={
  "the lord of the rings":"the rings of power",
  "lord of the rings":"the rings of power",
  "lord rings":"the rings of power"
 };
 const q=aliases[normalized]||normalized;if(q.length<2)return [];
 const titles=await listTitleKeys(env);
 return titles.map(title=>({title,score:titleMatchScore(q,title)})).filter(x=>x.score>=0.58).sort((a,b)=>b.score-a.score||a.title.localeCompare(b.title)).slice(0,8);
}
async function getItems(env:Env,title:string){
 const vault=env.MEDIA_VAULT;if(!vault)return [];
 const keys:string[]=[];let cursor:string|undefined;
 do{
  const result=await vault.list({prefix:"title:",limit:1000,...(cursor?{cursor}:{})});
  keys.push(...result.keys.filter(key=>canonicalSeriesTitle(key.name.slice(6))===title).map(key=>key.name));
  cursor=result.list_complete?undefined:result.cursor;
 }while(cursor);
 const idSet=new Set<number>();
 for(const key of keys){
  const ids=await vault.get(key,"json") as number[]|null;
  if(Array.isArray(ids))for(const id of ids)if(Number.isInteger(id))idSet.add(id);
 }
 const ids=[...idSet];const items:VaultItem[]=[];
 for(let offset=0;offset<ids.length;offset+=50){
  const batch=await Promise.all(ids.slice(offset,offset+50).map(id=>vault.get("item:"+id,"json") as Promise<VaultItem|null>));
  items.push(...batch.filter((x):x is VaultItem=>!!x));
 }
 return items.map(item=>({...item,title})).sort((a,b)=>(a.episode??99999)-(b.episode??99999)||b.createdAt-a.createdAt);
}
const row=(...buttons:Array<Record<string,unknown>>)=>buttons;
async function sendMenu(token:string,chatId:number,text:string,keyboard:unknown){await telegram(token,"sendMessage",{chat_id:chatId,text,reply_markup:keyboard,disable_web_page_preview:true})}
async function showTitles(env:Env,token:string,chatId:number,query:string,matches?:Array<{title:string;score:number}>){
 const results=matches??await searchTitles(env,query);
 if(!results.length){await sendMenu(token,chatId,"I couldn't find a close title match yet. Check the spelling or browse the catalogue.",{inline_keyboard:[row({text:"Browse all titles",callback_data:"browse:0"})]});return}
 const buttons=await Promise.all(results.map(async m=>[{text:displayTitle(m.title).slice(0,60),callback_data:await seriesCallback(env,m.title)}]));
 await sendMenu(token,chatId,"🎬 Matching titles for: "+query+"\nChoose a series to see its available episodes.",{inline_keyboard:[...buttons,row({text:"Browse all titles",callback_data:"browse:0"})]});
}
async function showBrowse(env:Env,token:string,chatId:number,offset:number){
 const titles=await listTitleKeys(env);const page=titles.slice(offset,offset+12);
 if(!page.length){await sendMenu(token,chatId,"No indexed titles yet. New eligible Media Vault posts appear here after they are indexed.",{inline_keyboard:[row({text:"Search titles",callback_data:"home:search"})]});return}
 const buttons=await Promise.all(page.map(async title=>[{text:displayTitle(title).slice(0,60),callback_data:await seriesCallback(env,title)}]));
 const nav=[] as Array<Record<string,unknown>>;if(offset>0)nav.push({text:"‹ Previous",callback_data:"browse:"+Math.max(0,offset-12)});if(offset+12<titles.length)nav.push({text:"Next ›",callback_data:"browse:"+(offset+12)});
 await sendMenu(token,chatId,"📚 MaseNet Media Vault\nChoose a title ("+(offset+1)+"–"+Math.min(offset+12,titles.length)+" of "+titles.length+"):",{inline_keyboard:[...buttons,...(nav.length?[nav]:[]),row({text:"Search",callback_data:"home:search"})]});
}
function formatBytes(bytes:number|null){if(!bytes||bytes<1)return "Size unknown";const units=["B","KB","MB","GB"];let n=bytes,i=0;while(n>=1024&&i<units.length-1){n/=1024;i++}return n.toFixed(i===0?0:1)+" "+units[i]}
function seasonNumber(item:VaultItem):number|null{if(item.season!=null)return item.season;const source=String(item.fileName||"")+" "+String(item.caption||"");const match=source.match(/\bS(\d{1,2})\s*E\s*\d{1,4}\b/i)||source.match(/\bseason\s*(\d{1,2})\b/i);return match?Number(match[1]):null}
function languageValue(item:VaultItem):string|null{if(item.language)return item.language;const source=String(item.fileName||"")+" "+String(item.caption||"");const match=source.match(/\b(english|multi(?:ple)?\s*sub(?:title)?s?|chinese|mandarin|korean|japanese|thai|vietnamese|indonesian|spanish|arabic)\b/i);return match?match[1].replace(/\s+/g," ").toLowerCase():null}
function seasonLabel(item:VaultItem){const season=seasonNumber(item);return season===null?"Season unknown":"Season "+season}
function episodeLabel(item:VaultItem){return item.episode==null?"Special / Unnumbered":"Episode "+item.episode}
function cleanFileName(item:VaultItem){const raw=String(item.fileName||"").split(/[\\/]/).pop()||item.mediaType.toUpperCase();return raw.replace(/^@?[a-z0-9_-]+[-_ ](?=S\d{1,2}E\d{1,4})/i,"").replace(/\s+/g," ").trim()}
function filteredItems(items:VaultItem[],type:string,value:string){if(!type||!value)return items;if(type==="quality")return items.filter(x=>(x.quality||"unknown")===value);if(type==="language")return items.filter(x=>(languageValue(x)||"unknown")===value);if(type==="season")return items.filter(x=>String(seasonNumber(x)??"unknown")===value);return items}
async function resolveSeriesTitle(env:Env,id:string):Promise<string|null>{
 if(id.startsWith("v")){
  try{const raw=id.slice(1).replace(/-/g,"+").replace(/_/g,"/");const binary=atob(raw+"=".repeat((4-raw.length%4)%4));const bytes=Uint8Array.from(binary,char=>char.charCodeAt(0));return new TextDecoder().decode(bytes)}catch{return null}
 }
 return await env.MEDIA_VAULT?.get("series-token:"+id)??null;
}
async function showCatalog(env:Env,token:string,chatId:number,id:string,page:number,type="",value=""){
 const title=await resolveSeriesTitle(env,id);if(!title){await sendMenu(token,chatId,"That title selection has expired. Search for it again.",{inline_keyboard:[row({text:"Browse titles",callback_data:"browse:0"})]});return}
 const all=await getItems(env,title);const items=filteredItems(all,type,value);const size=8;const selected=items.slice(page*size,(page+1)*size);
 if(!selected.length){await sendMenu(token,chatId,"No files match that filter. Choose another filter or clear it.",{inline_keyboard:[row({text:"Clear filters",callback_data:"catalog:"+id+":0"}),row({text:"Back to titles",callback_data:"browse:0"})]});return}
 const label=(x:VaultItem)=>[x.sizeBytes&&x.sizeBytes>0?formatBytes(x.sizeBytes):"",seasonNumber(x)===null?"": "S"+String(seasonNumber(x)).padStart(2,"0"),x.episode==null?"Special":"E"+String(x.episode).padStart(2,"0"),x.quality||"Quality unknown"].filter(Boolean).join(" • ").slice(0,60);
 const buttons=selected.map(item=>row({text:label(item).slice(0,60),callback_data:"filedetail:"+item.messageId}));
 const filters=row({text:"Quality"+(type==="quality"?" ✓":""),callback_data:"filtermenu:"+id+":quality:0"},{text:"Language"+(type==="language"?" ✓":""),callback_data:"filtermenu:"+id+":language:0"},{text:"Season"+(type==="season"?" ✓":""),callback_data:"filtermenu:"+id+":season:0"});
 const nav=[] as Array<Record<string,unknown>>;if(page>0)nav.push({text:"‹ BACK",callback_data:"catalog:"+id+":"+(page-1)+":"+type+":"+value});if((page+1)*size<items.length)nav.push({text:"NEXT ›",callback_data:"catalog:"+id+":"+(page+1)+":"+type+":"+value});
 const active=type&&value?"\nFilter: "+type+" — "+value:"";
 await sendMenu(token,chatId,"🎬 "+displayTitle(title)+"\nResults for "+displayTitle(title)+"\n"+items.length+" file results"+active+"\n\nChoose a file:",{inline_keyboard:[filters,...buttons,...(nav.length?[nav]:[]),row({text:"Clear filters",callback_data:"catalog:"+id+":0"},{text:"Back to titles",callback_data:"browse:0"})]});
}
async function showFilterMenu(env:Env,token:string,chatId:number,id:string,type:string,page:number){
 const title=await resolveSeriesTitle(env,id);if(!title)return;
 const items=await getItems(env,title);
 const values=[...new Set(items.map(x=>type==="quality"?(x.quality||"unknown"):type==="language"?(languageValue(x)||"unknown"):String(seasonNumber(x)??"unknown")))].sort();
 const selected=values.slice(page*12,(page+1)*12);
 const buttons=selected.map(value=>row({text:value==="unknown"?"Unknown":value,callback_data:"filter:"+id+":"+type+":"+value+":"+page}));
 const nav=[] as Array<Record<string,unknown>>;
 if(page>0)nav.push({text:"‹ Previous",callback_data:"filtermenu:"+id+":"+type+":"+(page-1)});
 if((page+1)*12<values.length)nav.push({text:"Next ›",callback_data:"filtermenu:"+id+":"+type+":"+(page+1)});
 await sendMenu(token,chatId,"Choose a "+type+" filter for "+displayTitle(title)+":",{inline_keyboard:[...buttons,...(nav.length?[nav]:[]),row({text:"Clear filter",callback_data:"catalog:"+id+":0"}),row({text:"Back to results",callback_data:"catalog:"+id+":0"})]});
}
async function showFileDetails(env:Env,token:string,chatId:number,messageId:number){
 const item=await env.MEDIA_VAULT?.get("item:"+messageId,"json") as VaultItem|null;
 if(!item){await sendMenu(token,chatId,"That file is no longer indexed.",{inline_keyboard:[row({text:"Browse titles",callback_data:"browse:0"})]});return}
 const details=["🎬 "+displayTitle(item.title),episodeLabel(item),seasonLabel(item),"Quality: "+(item.quality||"Unknown"),"Language: "+(languageValue(item)||"Unknown"),"File size: "+formatBytes(item.sizeBytes),"File: "+cleanFileName(item)];
 await sendMenu(token,chatId,details.join("\n")+"\n\nChoose how to receive the original Media Vault post.",{inline_keyboard:[row({text:"Get original file",callback_data:"file:"+messageId}),row({text:"Back to results",callback_data:await seriesCallback(env,item.title)})]});
}
async function handleCallback(env:Env,token:string,callback:TgCallback){
 const chatId=callback.message?.chat?.id;if(!chatId)return;
 const data=callback.data||"";
 if(data==="home:search"){await sendMenu(token,chatId,"🔎 Send me the drama or movie title you want to find. You can type it naturally—even if you're unsure of the exact spelling.",{inline_keyboard:[row({text:"Browse all titles",callback_data:"browse:0"})]});return}
 if(data.startsWith("browse:")){await showBrowse(env,token,chatId,Math.max(0,Number(data.split(":")[1])||0));return}
 if(data.startsWith("series:")){await showCatalog(env,token,chatId,data.slice(7),0);return}
 if(data.startsWith("catalog:")){const [,id,p,type,value]=data.split(":");await showCatalog(env,token,chatId,id,Math.max(0,Number(p)||0),type||"",value||"");return}
 if(data.startsWith("filtermenu:")){const [,id,type,p]=data.split(":");await showFilterMenu(env,token,chatId,id,type,Math.max(0,Number(p)||0));return}
 if(data.startsWith("filter:")){const [,id,type,value,p]=data.split(":");await showCatalog(env,token,chatId,id,0,type,value);return}
 if(data.startsWith("filedetail:")){const messageId=Number(data.slice("filedetail:".length));if(!Number.isSafeInteger(messageId)||messageId<=0){await sendMenu(token,chatId,"That file selection is invalid. Please choose the file again.",{inline_keyboard:[row({text:"Browse titles",callback_data:"browse:0"})]});return}await showFileDetails(env,token,chatId,messageId);return}
 if(data.startsWith("file:")){const messageId=Number(data.slice(5));const item=await env.MEDIA_VAULT?.get("item:"+messageId,"json") as VaultItem|null;if(!item){await sendMenu(token,chatId,"That file is no longer indexed.",{inline_keyboard:[row({text:"Browse titles",callback_data:"browse:0"})]});return}await telegram(token,"forwardMessage",{chat_id:chatId,from_chat_id:item.chatId,message_id:item.messageId});return}
}
export const onRequestPost:PagesFunction<Env>=async({request,env})=>{
 const token=env.TELEGRAM_BOT_TOKEN;if(!token)return json({ok:false,error:"Bot is not configured."},503);
 const expected=env.TELEGRAM_WEBHOOK_SECRET||"";const received=request.headers.get("X-Telegram-Bot-Api-Secret-Token")||"";
 if(!expected)return json({ok:false,error:"Webhook secret is not configured."},503);
 if(received.length!==expected.length)return json({ok:false},401);
 let mismatch=0;for(let i=0;i<expected.length;i++)mismatch|=expected.charCodeAt(i)^received.charCodeAt(i);if(mismatch!==0)return json({ok:false},401);
 let update:TgUpdate;try{update=await request.json() as TgUpdate}catch{return json({ok:false},400)}
 try{await env.MEDIA_VAULT?.put("diagnostic:update:last",JSON.stringify({at:Date.now(),kind:update.callback_query?"callback":update.channel_post?"channel_post":update.message?"message":"other",chatId:update.message?.chat?.id||update.callback_query?.message?.chat?.id||update.channel_post?.chat?.id||null}),{expirationTtl:86400})}catch(error){console.error("Webhook update diagnostic write failed",error)}
 if(update.channel_post){if(update.channel_post.chat?.id&&String(update.channel_post.text||"").trim().split(/\s+/)[0]?.split("@")[0]==="/vaultid"){try{await telegram(token,"sendMessage",{chat_id:update.channel_post.chat.id,text:"MaseNet Media Vault channel ID: "+update.channel_post.chat.id+"\nRemove this setup post after copying the ID."});return json({ok:true,vaultIdReported:true})}catch{return json({ok:false},502)}}try{return json({ok:true,channelPost:true,indexed:await indexVaultPost(env,update.channel_post)})}catch{return json({ok:false,error:"Vault index write failed."},500)}}
 if(update.callback_query){
  const callback=update.callback_query;
  // Acknowledge immediately so Telegram stops showing the button spinner,
  // even if a KV read or a subsequent message send is slow or fails.
  try{await telegram(token,"answerCallbackQuery",{callback_query_id:callback.id})}catch(error){console.error("Telegram callback acknowledgement failed",error)}
  try{await handleCallback(env,token,callback);return json({ok:true,callback:true})}
  catch(error){
   const detail=error instanceof Error?error.message:String(error);
   console.error("MaseNet Media Vault callback failed",detail);
   // Keep a short-lived, non-secret diagnostic so the failing callback can be
   // identified without exposing bot tokens, user messages, or media contents.
   try{await env.MEDIA_VAULT?.put("diagnostic:callback:last",JSON.stringify({at:Date.now(),action:(callback.data||"").split(":")[0].slice(0,24),callbackData:(callback.data||"").slice(0,64),error:detail.slice(0,300)}),{expirationTtl:86400})}catch(writeError){console.error("Callback diagnostic write failed",writeError)}
   const chatId=callback.message?.chat?.id;
   if(chatId){try{await sendMenu(token,chatId,"I couldn't load that selection just now. Please try again, or return to the title list.",{inline_keyboard:[row({text:"Browse all titles",callback_data:"browse:0"}),row({text:"Search titles",callback_data:"home:search"})]})}catch(sendError){console.error("Callback fallback message failed",sendError)}}
   // Return 200: Telegram should not keep retrying an interactive callback
   // after the user has already received (or been offered) a recovery path.
   return json({ok:true,callback:true,recovered:true})
  }
 }
 try{
 const message=update.message;const chatId=message?.chat?.id;const text=String(message?.text||"").trim();if(!chatId||!text)return json({ok:true,ignored:true});
 const webapp=(env.TELEGRAM_WEBAPP_URL||"https://masetv-cloudflare-migration.pages.dev").trim();
 const baseKeyboard={inline_keyboard:[row({text:"🔎 Search dramas & movies",callback_data:"home:search"}),row({text:"📚 Browse all titles",callback_data:"browse:0"}),row({text:"Open MaseNet",web_app:{url:webapp}})]};
 const linkCommand=text.match(/^\/(?:download|link)(?:@\w+)?\s+(https:\/\/\S+)/i);
 const pastedUrl=linkCommand?.[1]||(/^https:\/\/\S+$/i.test(text)?text:null);
 const directLink=pastedUrl?externalHttpsUrl(pastedUrl.replace(/[),.]+$/,"")):null;
 if(/^\/(start|help)(?:@\w+)?/i.test(text)){await sendMenu(token,chatId,"🎬 Welcome to MaseNet Media Finder!\n\nSearch by title, browse the catalogue, choose a series, select an episode, then choose a file. The bot forwards the original post from the connected Media Vault.\n\nYou can also type a title directly—no command needed.",baseKeyboard);return json({ok:true})}
 if(/^\/(?:find|search)(?:@\w+)?\s+(.+)/i.test(text)){await showTitles(env,token,chatId,text.replace(/^\/(?:find|search)(?:@\w+)?\s+/i,""));return json({ok:true})}
 if(/^\/(?:download|link)(?:@\w+)?/i.test(text)||pastedUrl){if(directLink){await sendMenu(token,chatId,"External link received. Open the original source below. MaseNet does not host or copy the media file.",{inline_keyboard:[row({text:"Open external episode / download",url:directLink})]})}else await sendMenu(token,chatId,"Please send a valid public HTTPS episode URL. MaseNet shares the original link only; it will not fetch or host it.",baseKeyboard);return json({ok:true})}
 if(/^\/privacy(?:@\w+)?/i.test(text)){await sendMenu(token,chatId,"MaseNet does not save bot messages, profiles, watch history or personal details in an application database. The Media Vault index stores only authorized source-channel message references and episode metadata—not media files or viewer history.",baseKeyboard);return json({ok:true})}
 let titleMatches=[] as Awaited<ReturnType<typeof searchTitles>>;
 try{titleMatches=await searchTitles(env,text)}catch(searchError){
  const reason=searchError instanceof Error?searchError.message:String(searchError);
  console.error("MaseNet title search failed",reason);
  try{await env.MEDIA_VAULT?.put("diagnostic:search:last",JSON.stringify({at:Date.now(),error:reason.slice(0,300)}),{expirationTtl:86400})}catch(writeError){console.error("Search diagnostic write failed",writeError)}
  await sendMenu(token,chatId,"The catalogue search is temporarily unavailable. You can still browse the indexed titles below.",{inline_keyboard:[row({text:"Browse all titles",callback_data:"browse:0"}),row({text:"Search again",callback_data:"home:search"})]});
  return json({ok:true,recovered:true,searchUnavailable:true});
 }
 if(titleMatches.length&&titleMatches[0].score>=0.48){await showTitles(env,token,chatId,text,titleMatches);return json({ok:true,titleSearch:true})}
 // Recognized franchise/series searches must never fall through to general AI chat.
 // An empty catalogue result is safer than inventing a description or suggesting an unrelated title.
 const normalizedQuery=normalizeTitle(text);
 const knownVaultTitleQueries=new Set(["the lord of the rings","lord of the rings","lord rings","the rings of power","rings of power"]);
 if(knownVaultTitleQueries.has(normalizedQuery)){await showTitles(env,token,chatId,text,[]);return json({ok:true,titleSearch:true,found:false})}
 try{const reply=await statelessReply(env,text,"You are MaseNet Assistant. Help with MaseNet navigation, external media links, playback troubleshooting and general questions. Be concise. If asked to find a vault episode, tell the user to type the title directly or tap Search; do not require a command. Never invent links or claim to search sources.");await telegram(token,"sendMessage",{chat_id:chatId,text:reply.slice(0,3900),reply_markup:baseKeyboard,disable_web_page_preview:true});return json({ok:true,stored:false,history:false})}
 catch{await sendMenu(token,chatId,"I couldn't reach the assistant right now. You can still search the Media Vault by title below.",baseKeyboard);return json({ok:true})}
 }catch(error){const detail=error instanceof Error?error.message:String(error);const recoveryChatId=update.message?.chat?.id;console.error("MaseNet Telegram message handler failed",detail);try{await env.MEDIA_VAULT?.put("diagnostic:message:last",JSON.stringify({at:Date.now(),kind:/^\/(start|help)/i.test(String(update.message?.text||""))?"start":"text",error:detail.slice(0,300)}),{expirationTtl:86400})}catch(writeError){console.error("Message diagnostic write failed",writeError)}if(recoveryChatId){try{await sendMenu(token,recoveryChatId,"I couldn't process that message just now. Please try again.",{inline_keyboard:[row({text:"Browse all titles",callback_data:"browse:0"}),row({text:"Search titles",callback_data:"home:search"})]})}catch(sendError){console.error("Message recovery send failed",sendError)}}return json({ok:true,recovered:true})}
};
export const onRequestGet:PagesFunction<Env>=async({env})=>{
 const token=env.TELEGRAM_BOT_TOKEN,secret=env.TELEGRAM_WEBHOOK_SECRET;
 if(!token||!secret)return json({service:"MaseNet Telegram Media Vault bot",configured:false,webhookRegistered:false,storage:false,history:false},503);
 const webhookUrl="https://masetv-cloudflare-migration.pages.dev/api/telegram/webhook";
 try{
  // Identify the exact Telegram bot bound to this deployment without exposing its token.
  const me=await telegram(token,"getMe",{}) as {id?:number;username?:string};
  const info=await telegram(token,"getWebhookInfo",{}) as {url?:string;allowed_updates?:string[]};
  const required=["channel_post","message","callback_query"];
  const missing=required.some(update=>!info.allowed_updates?.includes(update));
  const updated=info.url!==webhookUrl||missing;
  if(updated)await telegram(token,"setWebhook",{url:webhookUrl,secret_token:secret,allowed_updates:required,drop_pending_updates:false});
  const verified=updated?await telegram(token,"getWebhookInfo",{}) as {url?:string;allowed_updates?:string[]}:info;
  const webhookRegistered=verified.url===webhookUrl&&required.every(update=>verified.allowed_updates?.includes(update));
  return json({service:"MaseNet Telegram Media Vault bot",configured:true,botUsername:me.username||null,botId:me.id||null,expectedBot:"MaseTv_Bot",botIdentityMatches:(me.username||"").toLowerCase()==="masetv_bot",webhookRegistered,webhookUrl:verified.url||null,allowedUpdates:verified.allowed_updates||[],updated,storage:"metadata-only KV",history:false},webhookRegistered?200:502);
 }catch(error){
  console.error("Telegram bot identity/webhook verification failed",error instanceof Error?error.message:String(error));
  return json({service:"MaseNet Telegram Media Vault bot",configured:true,webhookRegistered:false,error:"Telegram bot identity or webhook could not be verified.",storage:"metadata-only KV",history:false},502);
 }
};
