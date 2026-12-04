const gone=(body:unknown,status=410)=>Response.json(body,{status,headers:{"Cache-Control":"no-store","X-MaseNet-Storage":"disabled"}});
const methods:Record<string,string>={"/api/catalog/search":"POST","/api/assistant":"POST","/api/telegram/access-status":"POST","/api/telegram/webhook":"POST","/api/health":"GET"};
function clearAuthCookies(headers:Headers){
 const expires="; Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT; Path=/; Secure; HttpOnly; SameSite=Lax";
 headers.append("Set-Cookie","masetv_user_session="+expires);
 headers.append("Set-Cookie","masetv_session="+expires);
}
export const onRequest:PagesFunction=async({request,next})=>{
 const url=new URL(request.url),path=url.pathname;
 if(path==="/api/telegram/webhook"&&request.method==="GET")return next();
 if(path==="/api/auth/logout"){
  const headers=new Headers({"Cache-Control":"no-store","Content-Type":"application/json"});
  clearAuthCookies(headers);
  return new Response(JSON.stringify({ok:true,loggedOut:true,storageDisabled:true}),{status:200,headers});
 }
 if(path==="/admin-portal"||path.startsWith("/admin-portal/"))return gone({error:"The legacy database-backed admin portal has been retired."});
 if(path.startsWith("/api/")){
  if(methods[path]===request.method)return next();
  if(methods[path])return gone({ok:false,error:"Method not allowed."},405);
  return gone({ok:false,error:"This legacy endpoint has been retired in the MaseNet no-storage rebuild.",storageDisabled:true});
 }
 const response=await next();
 if(path==="/"){
  const headers=new Headers(response.headers);
  clearAuthCookies(headers);
  headers.set("Cache-Control","no-store");
  return new Response(response.body,{status:response.status,statusText:response.statusText,headers});
 }
 return response;
};