interface Env { TELEGRAM_BOT_TOKEN?:string; }
const json=(data:unknown,status=200)=>Response.json(data,{status,headers:{"Cache-Control":"no-store","Pragma":"no-cache"}});
const hex=(bytes:ArrayBuffer)=>Array.from(new Uint8Array(bytes),b=>b.toString(16).padStart(2,"0")).join("");
async function hmac(key:CryptoKey,data:string){return crypto.subtle.sign("HMAC",key,new TextEncoder().encode(data))}
async function verifyInitData(initData:string,token:string){
 const params=new URLSearchParams(initData);const supplied=params.get("hash")||"";if(!supplied)return null;params.delete("hash");
 const authDate=Number(params.get("auth_date")||0);if(!authDate||Math.abs(Date.now()/1000-authDate)>86400)return null;
 const entries:Array<[string,string]>=[];params.forEach((value,key)=>entries.push([key,value]));
 const check=entries.sort(([a],[b])=>a.localeCompare(b)).map(([k,v])=>k+"="+v).join("\n");
 const seed=await crypto.subtle.importKey("raw",new TextEncoder().encode("WebAppData"),{name:"HMAC",hash:"SHA-256"},false,["sign"]);
 const secret=await hmac(seed,token);const key=await crypto.subtle.importKey("raw",secret,{name:"HMAC",hash:"SHA-256"},false,["sign"]);
 const calculated=hex(await hmac(key,check));if(calculated.length!==supplied.length)return null;
 let diff=0;for(let i=0;i<calculated.length;i++)diff|=calculated.charCodeAt(i)^supplied.charCodeAt(i);if(diff!==0)return null;
 try{return JSON.parse(params.get("user")||"{}") as {id?:number}}catch{return null}
}
async function member(token:string,channel:string,userId:number){
 const response=await fetch("https://api.telegram.org/bot"+token+"/getChatMember",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({chat_id:channel,user_id:userId})});
 if(!response.ok)return false;const data=await response.json() as {ok?:boolean;result?:{status?:string;is_member?:boolean}};
 return data.ok===true&&Boolean(data.result)&&( ["member","administrator","creator"].includes(data.result!.status||"") || (data.result!.status==="restricted"&&data.result!.is_member===true));
}
export const onRequestPost = async ({request,env}:{request:Request;env:Env})=>{
 if(!env.TELEGRAM_BOT_TOKEN)return json({error:"Telegram membership verification is not configured."},503);
 let body:{initData?:unknown};try{body=await request.json() as {initData?:unknown}}catch{return json({error:"Telegram Mini App data is required."},400)}
 const user=await verifyInitData(String(body.initData||""),env.TELEGRAM_BOT_TOKEN);if(!user?.id)return json({error:"Open MaseNet from the official Telegram Mini App to verify membership."},401);
 try{
  const [main,drama]=await Promise.all([member(env.TELEGRAM_BOT_TOKEN,"@MaseMediaTv",user.id),member(env.TELEGRAM_BOT_TOKEN,"@MoonDramaC",user.id)]);
  return json({ok:true,verified:main&&drama,channels:[{name:"MaseMediaTv",joined:main,url:"https://t.me/MaseMediaTv"},{name:"MoonDramaC",joined:drama,url:"https://t.me/MoonDramaC"}],youtubeUrl:"https://youtube.com/@masemedia_tv",stored:false});
 }catch{return json({error:"Telegram could not verify membership just now. Please retry."},502)}
};