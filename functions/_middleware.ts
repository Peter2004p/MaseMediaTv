const gone=(body:unknown,status=410)=>Response.json(body,{status,headers:{"Cache-Control":"no-store","X-MaseNet-Storage":"disabled"}});
const methods:Record<string,string>={"/api/catalog/search":"POST","/api/assistant":"POST","/api/telegram/access-status":"POST","/api/telegram/webhook":"POST","/api/health":"GET"};
export const onRequest:PagesFunction=async({request,next})=>{
 const path=new URL(request.url).pathname;if(!path.startsWith("/api/"))return next();
 if(methods[path]===request.method)return next();
 if(methods[path])return gone({ok:false,error:"Method not allowed."},405);
 return gone({ok:false,error:"This legacy endpoint has been retired in the MaseNet no-storage rebuild.",storageDisabled:true});
};