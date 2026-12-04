import {statelessReply} from "../../_shared/stateless-ai";
import type {StatelessAIEnv} from "../../_shared/stateless-ai";
interface Env extends StatelessAIEnv {
 TELEGRAM_BOT_TOKEN?:string;
 TELEGRAM_WEBHOOK_SECRET?:string;
 TELEGRAM_WEBAPP_URL?:string;
 TELEGRAM_MEDIA_VAULT_CHAT_ID?:string;
 MEDIA_VAULT?:KVNamespace;
}
type TgMessage={message_id?:number;chat?:{id?:number;type?:string};text?:string;caption?:string;from?:{first_name?:string};video?:unknown;document?:unknown;audio?:unknown;animation?:unknown;photo?:unknown};
type TgUpdate={message?:TgMessage;channel_post?:TgMessage};
type VaultItem={chatId:number;messageId:number;title:string;episode:number|null;mediaType:string;caption:string;createdAt:number};
const json=(data:unknown,status=200)=>Response.json(data,{status,headers:{"Cache-Control":"no-store"}});
async function telegram(token:string,method:string,payload:Record<string,unknown>){
 const response=await fetch("https://api.telegram.org/bot"+token+"/"+method,{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(payload)});
 if(!response.ok)throw new Error("Telegram API unavailable");
 const data=await response.json() as {ok?:boolean;result?:unknown};
 if(data.ok!==true)throw new Error("Telegram API rejected the request");
 return data.result;
}
function externalHttpsUrl(value:string):string|null{
 try{const url=new URL(value);if(url.protocol!=="https:"||url.username||url.password||url.hostname==="localhost"||url.hostname.endsWith(".localhost")||url.hostname.endsWith(".local"))return null;if(!url.hostname.includes(".")||/^\d+(\.\d+){3}$/.test(url.hostname)||url.hostname.startsWith("[")||url.hostname==="0.0.0.0")return null;return url.toString().slice(0,2000)}catch{return null}
}
function normalizeTitle(value:string){return value.toLowerCase().normalize("NFKD").replace(/[\u0300-\u036f]/g,"").replace(/[^a-z0-9]+/g," ").trim().replace(/\s+/g," ")}
function parseVaultPost(message:TgMessage):VaultItem|null{
 const caption=String(message.caption||message.text||"").trim();if(!caption||!message.chat?.id||!message.message_id)return null;
 const lines=caption.split(/\r?\n/).map(x=>x.trim()).filter(Boolean);const first=lines[0];
 const episodeMatch=caption.match(/\b(?:episode|ep|e)\s*[-:#]?\s*0*(\d{1,4})\b/i);
 const title=normalizeTitle(first.replace(/\b(?:episode|ep|e)\s*[-:#]?\s*0*\d{1,4}\b/i,"").replace(/[|—–:]+$/,""));
 if(title.length<2)return null;
 const mediaType=message.video?"video":message.document?"document":message.audio?"audio":message.animation?"animation":message.photo?"photo":"text";
 if(mediaType==="text")return null;
 return {chatId:message.chat.id,messageId:message.message_id,title,episode:episodeMatch?Number(episodeMatch[1]):null,mediaType,caption:caption.slice(0,1000),createdAt:Date.now()};
}
async function indexVaultPost(env:Env,message:TgMessage){
 const vault=env.MEDIA_VAULT;const configured=Number(env.TELEGRAM_MEDIA_VAULT_CHAT_ID);
 if(!vault||!configured||message.chat?.id!==configured)return false;
 const item=parseVaultPost(message);if(!item)return false;
 await vault.put("item:"+item.messageId,JSON.stringify(item));
 const key="title:"+item.title;const existing=await vault.get(key,"json") as number[]|null;
 const ids=Array.isArray(existing)?existing.filter(x=>Number.isInteger(x)):[];if(!ids.includes(item.messageId))ids.push(item.messageId);
 await vault.put(key,JSON.stringify(ids.slice(-250)));
 return true;
}
async function findVaultItems(env:Env,query:string):Promise<VaultItem[]>{
 const vault=env.MEDIA_VAULT;if(!vault)return [];
 const match=query.match(/\b(?:episode|ep|e)\s*[-:#]?\s*0*(\d{1,4})\b/i);const episode=match?Number(match[1]):null;
 const title=normalizeTitle(query.replace(/\b(?:episode|ep|e)\s*[-:#]?\s*0*\d{1,4}\b/i,""));if(title.length<2)return [];
 const ids=await vault.get("title:"+title,"json") as number[]|null;if(!Array.isArray(ids))return [];
 const found=await Promise.all(ids.slice(-50).map(id=>vault.get("item:"+id,"json") as Promise<VaultItem|null>));
 return found.filter((x):x is VaultItem=>!!x&&(!episode||x.episode===episode)).reverse();
}
export const onRequestPost:PagesFunction<Env>=async({request,env})=>{
 const token=env.TELEGRAM_BOT_TOKEN;if(!token)return json({ok:false,error:"Bot is not configured."},503);
 const expected=env.TELEGRAM_WEBHOOK_SECRET||"";const received=request.headers.get("X-Telegram-Bot-Api-Secret-Token")||"";
 if(!expected)return json({ok:false,error:"Webhook secret is not configured."},503);
 if(received.length!==expected.length)return json({ok:false},401);
 let mismatch=0;for(let i=0;i<expected.length;i++)mismatch|=expected.charCodeAt(i)^received.charCodeAt(i);if(mismatch!==0)return json({ok:false},401);
 let update:TgUpdate;try{update=await request.json() as TgUpdate}catch{return json({ok:false},400)}
 const channelPost=update.channel_post;
 if(channelPost?.chat?.id&&channelPost.text?.trim().split(/\s+/)[0]?.split("@")[0]==="/vaultid"){
  try{await telegram(token,"sendMessage",{chat_id:channelPost.chat.id,text:"MaseNet Media Vault channel ID: "+channelPost.chat.id+"\nCopy this ID into the Cloudflare secret TELEGRAM_MEDIA_VAULT_CHAT_ID, then remove this setup post."});return json({ok:true,vaultIdReported:true})}catch{return json({ok:false,error:"Could not report channel ID."},502)}
 }
 if(channelPost){try{const indexed=await indexVaultPost(env,channelPost);return json({ok:true,channelPost:true,indexed})}catch{return json({ok:false,error:"Vault index write failed."},500)}}
 const message=update.message;const chatId=message?.chat?.id;const text=String(message?.text||"").trim();if(!chatId||!text)return json({ok:true,ignored:true});
 const webapp=(env.TELEGRAM_WEBAPP_URL||"https://masetv-cloudflare-migration.pages.dev").trim();
 const keyboard={inline_keyboard:[[{text:"Open MaseNet",web_app:{url:webapp}}],[{text:"Join MaseMediaTv",url:"https://t.me/MaseMediaTv"},{text:"Join MoonDramaC",url:"https://t.me/MoonDramaC"}]]};
 let reply="";let replyMarkup:Record<string,unknown>=keyboard;
 const findCommand=text.match(/^\/(?:find|search)(?:@\w+)?\s+(.+)/i);
 const linkCommand=text.match(/^\/(?:download|link)(?:@\w+)?\s+(https:\/\/\S+)/i);
 const pastedUrl=linkCommand?.[1]||(/^https:\/\/\S+$/i.test(text)?text:null);
 const directLink=pastedUrl?externalHttpsUrl(pastedUrl.replace(/[),.]+$/,"")):null;
 if(findCommand){
  const matches=await findVaultItems(env,findCommand[1]);
  if(!matches.length)reply="I couldn't find that title in the Media Vault index yet. New channel posts are indexed after the vault is connected. Try /find followed by the exact title and episode number.";
  else if(matches.length===1){const item=matches[0];await telegram(token,"forwardMessage",{chat_id:chatId,from_chat_id:item.chatId,message_id:item.messageId});reply="Found it: "+item.title+(item.episode?" — Episode "+item.episode:"")+". I've forwarded the original channel post.";}
  else{reply="I found several matches. Reply with /find followed by the exact title and episode number.\n\n"+matches.slice(0,8).map(x=>x.title+(x.episode?" — Episode "+x.episode:"")).join("\n");}
 }
 else if(/^\/(start|help)(?:@\w+)?/i.test(text))reply="Welcome to MaseNet. I can answer questions about the app, external playback and troubleshooting.\n\nFind an indexed Media Vault episode with /find Title Episode 3. The bot forwards the original Telegram post; MaseNet does not host or proxy media.\n\nTo share an existing external download URL, send /download followed by its HTTPS link.";
 else if(/^\/(?:download|link)(?:@\w+)?/i.test(text)||pastedUrl){
  if(directLink){reply="External episode link received. Open the original source below. MaseNet does not host or copy the media file. The source provider controls whether the link works or expires.";replyMarkup={inline_keyboard:[[{text:"Open external episode / download",url:directLink}],[{text:"Open MaseNet",web_app:{url:webapp}}]]}}
  else reply="Please send a valid public HTTPS episode URL, for example:\n/download https://example.com/episode.mkv\n\nMaseNet shares the original link only; it will not fetch or host the file.";
 }
 else if(/^\/privacy(?:@\w+)?/i.test(text))reply="MaseNet does not save your bot messages, profile, watch history or personal details in an application database. The Media Vault index stores only authorized source-channel message references and episode metadata, not media files or viewer history.";
 else{
  try{reply=await statelessReply(env,text,"You are MaseNet Assistant. Help with MaseNet navigation, external media links, playback troubleshooting and general questions. Be concise. Never claim MaseNet hosts files, stores user data, or has checked a source unless the user supplied it. If asked to find a vault episode, explain to use /find Title Episode 3. Never invent links or claim to search sources.");}
  catch{reply="I’m sorry, I could not reach the assistant service right now. Please try again shortly.";}
 }
 try{await telegram(token,"sendMessage",{chat_id:chatId,text:reply.slice(0,3900),reply_markup:replyMarkup,disable_web_page_preview:true});return json({ok:true,stored:false,history:false,externalLinkShared:Boolean(directLink)})}catch{return json({ok:false,error:"Message delivery failed."},502)}
};
export const onRequestGet:PagesFunction<Env>=async({env})=>{
 const token=env.TELEGRAM_BOT_TOKEN,secret=env.TELEGRAM_WEBHOOK_SECRET;
 if(!token||!secret)return json({service:"MaseNet Telegram Media Vault bot",configured:false,webhookRegistered:false,storage:false,history:false},503);
 const webhookUrl="https://masetv-cloudflare-migration.pages.dev/api/telegram/webhook";
 try{const info=await telegram(token,"getWebhookInfo",{}) as {url?:string;allowed_updates?:string[]};if(info.url!==webhookUrl||!info.allowed_updates?.includes("channel_post")||!info.allowed_updates?.includes("message")){await telegram(token,"setWebhook",{url:webhookUrl,secret_token:secret,allowed_updates:["message","channel_post"],drop_pending_updates:false});return json({service:"MaseNet Telegram Media Vault bot",configured:true,webhookRegistered:true,updated:true,storage:"metadata-only KV",history:false})}return json({service:"MaseNet Telegram Media Vault bot",configured:true,webhookRegistered:true,updated:false,storage:"metadata-only KV",history:false})}catch{return json({service:"MaseNet Telegram Media Vault bot",configured:true,webhookRegistered:false,error:"Telegram webhook could not be verified or configured.",storage:"metadata-only KV",history:false},502)}
};
