import {statelessReply} from "../_shared/stateless-ai";
import type {StatelessAIEnv} from "../_shared/stateless-ai";
const json=(data:unknown,status=200)=>Response.json(data,{status,headers:{"Cache-Control":"no-store","Pragma":"no-cache"}});
export const onRequestPost:PagesFunction<StatelessAIEnv>=async({request,env})=>{
 let body:{message?:unknown};try{body=await request.json() as {message?:unknown}}catch{return json({error:"A message is required."},400)}
 const message=String(body.message||"").trim().slice(0,3000);if(message.length<2)return json({error:"Please enter a longer message."},400);
 try{return json({reply:await statelessReply(env,message),stored:false,history:false})}
 catch{return json({error:"MaseNet Assistant could not reach its AI provider. Please retry."},502)}
};