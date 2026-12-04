// The legacy account/session creation flow is retired. Membership checks are stateless.
export const onRequestPost:PagesFunction=async()=>Response.json({ok:false,error:"Account sessions have been removed. Open the stateless MaseNet Mini App instead.",storageDisabled:true},{status:410,headers:{"Cache-Control":"no-store"}});
