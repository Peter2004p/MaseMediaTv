import {statelessReply} from "../../_shared/stateless-ai";
import type {StatelessAIEnv} from "../../_shared/stateless-ai";
interface Env extends StatelessAIEnv { TELEGRAM_BOT_TOKEN?:string; TELEGRAM_WEBHOOK_SECRET?:string; TELEGRAM_WEBAPP_URL?:string; }
const json=(data:unknown,status=200)=>Response.json(data,{status,headers:{"Cache-Control":"no-store"}});
async function telegram(token:string,method:string,payload:Record<string,unknown>){
 const response=await fetch("https://api.telegram.org/bot"+token+"/"+method,{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(payload)});
 if(!response.ok)throw new Error("Telegram API unavailable");
 const data=await response.json() as {ok?:boolean;result?:unknown};
 if(data.ok!==true)throw new Error("Telegram API rejected the request");
 return data.result;
}
export const onRequestPost:PagesFunction<Env>=async({request,env})=>{
 const token=env.TELEGRAM_BOT_TOKEN;if(!token)return json({ok:false,error:"Bot is not configured."},503);
 const expected=env.TELEGRAM_WEBHOOK_SECRET||"";const received=request.headers.get("X-Telegram-Bot-Api-Secret-Token")||"";
 if(!expected)return json({ok:false,error:"Webhook secret is not configured."},503);
 if(received.length!==expected.length)return json({ok:false},401);
 let mismatch=0;for(let i=0;i<expected.length;i++)mismatch|=expected.charCodeAt(i)^received.charCodeAt(i);if(mismatch!==0)return json({ok:false},401);
 let update:{message?:{chat?:{id?:number};text?:string;from?:{first_name?:string}}};try{update=await request.json() as typeof update}catch{return json({ok:false},400)}
 const message=update.message;const chatId=message?.chat?.id;const text=String(message?.text||"").trim();if(!chatId||!text)return json({ok:true,ignored:true});
 const webapp=(env.TELEGRAM_WEBAPP_URL||"https://masetv-cloudflare-migration.pages.dev").trim();
 const keyboard={inline_keyboard:[[{text:"Open MaseNet",web_app:{url:webapp}}],[{text:"Join MaseMediaTv",url:"https://t.me/MaseMediaTv"},{text:"Join MoonDramaC",url:"https://t.me/MoonDramaC"}]]};
 let reply="";
 if(/^\/(start|help)(?:@\w+)?/i.test(text))reply="Welcome to MaseNet. I can answer questions about the app, external playback, downloads and troubleshooting. MaseNet does not host media or keep viewer accounts or chat history.\n\nOpen the Mini App or ask me a question.";
 else if(/^\/privacy(?:@\w+)?/i.test(text))reply="MaseNet does not save your bot messages, profile, watch history or personal details in an application database. Telegram and any AI provider may process messages under their own policies.";
 else {
  try{reply=await statelessReply(env,text,"You are MaseNet Assistant. Help with MaseNet navigation, external media links, playback troubleshooting and general questions. Be concise. Never claim MaseNet hosts files, stores user data, or has checked a source unless the user supplied it. Do not request passwords or login codes.");}
  catch{reply="I’m sorry, I could not reach the assistant service right now. Please try again shortly.";}
 }
 try{await telegram(token,"sendMessage",{chat_id:chatId,text:reply.slice(0,3900),reply_markup:keyboard,disable_web_page_preview:true});return json({ok:true,stored:false,history:false})}
 catch{return json({ok:false,error:"Message delivery failed."},502)}
};
export const onRequestGet:PagesFunction<Env>=async({env})=>{
 const token=env.TELEGRAM_BOT_TOKEN,secret=env.TELEGRAM_WEBHOOK_SECRET;
 if(!token||!secret)return json({service:"MaseNet stateless Telegram bot",configured:false,webhookRegistered:false,storage:false,history:false},503);
 const webhookUrl="https://masetv-cloudflare-migration.pages.dev/api/telegram/webhook";
 try{
  const info=await telegram(token,"getWebhookInfo",{}) as {url?:string};
  if(info.url!==webhookUrl){
   await telegram(token,"setWebhook",{url:webhookUrl,secret_token:secret,allowed_updates:["message"],drop_pending_updates:false});
   return json({service:"MaseNet stateless Telegram bot",configured:true,webhookRegistered:true,updated:true,storage:false,history:false});
  }
  return json({service:"MaseNet stateless Telegram bot",configured:true,webhookRegistered:true,updated:false,storage:false,history:false});
 }catch{return json({service:"MaseNet stateless Telegram bot",configured:true,webhookRegistered:false,error:"Telegram webhook could not be verified or configured.",storage:false,history:false},502)}
};
