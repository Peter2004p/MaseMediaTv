const gone=(body:unknown,status=410)=>Response.json(body,{status,headers:{"Cache-Control":"no-store","X-MaseNet-Storage":"disabled"}});
const allowed=new Set(["/api/catalog/search","/api/health"]);
export const onRequest:PagesFunction=async({request,next})=>{
 const path=new URL(request.url).pathname;
 if(!path.startsWith("/api/"))return next();
 if(path==="/api/catalog/search"&&request.method==="POST")return next();
 if(path==="/api/health"&&request.method==="GET")return next();
 if(allowed.has(path))return gone({ok:false,error:"Method not allowed."},405);
 return gone({ok:false,error:"This legacy endpoint has been retired in the MaseNet no-storage rebuild.",storageDisabled:true});
};