import {Component,StrictMode,type ErrorInfo,type ReactNode} from "react";
import {createRoot} from "react-dom/client";
import NoStorageApp from "./NoStorageApp";
import "./index.css";
import "./no-storage.css";

// Remove browser-side state left by the retired account/profile implementation.
// This origin is now intentionally stateless.
try { window.localStorage.clear(); window.sessionStorage.clear(); } catch {}
if ("serviceWorker" in navigator) {
 void navigator.serviceWorker.getRegistrations().then(items=>Promise.all(items.map(item=>item.unregister()))).catch(()=>{});
}
if ("caches" in window) {
 void window.caches.keys().then(keys=>Promise.all(keys.map(key=>window.caches.delete(key)))).catch(()=>{});
}
if ("indexedDB" in window && "databases" in window.indexedDB) {
 void window.indexedDB.databases().then(items=>Promise.all(items.map(item=>item.name).filter((name):name is string=>Boolean(name)).map(name=>new Promise<void>(resolve=>{
  const request=window.indexedDB.deleteDatabase(name);
  request.onsuccess=()=>resolve();request.onerror=()=>resolve();request.onblocked=()=>resolve();
 })))).catch(()=>{});
}
class ErrorBoundary extends Component<{children:ReactNode},{failed:boolean}>{
 state={failed:false};
 static getDerivedStateFromError(){return{failed:true}}
 componentDidCatch(error:Error,info:ErrorInfo){console.error("MaseNet interface error",error.name,info.componentStack?.slice(0,300))}
 render(){return this.state.failed?<main style={{minHeight:"100dvh",display:"grid",placeContent:"center",padding:24,background:"#080a09",color:"#f2f2eb",textAlign:"center"}}><h1>MaseNet could not load</h1><p>Please reload the page.</p><button onClick={()=>window.location.reload()}>Reload</button></main>:this.props.children}
}
const root=document.getElementById("root");if(root)createRoot(root).render(<StrictMode><ErrorBoundary><NoStorageApp/></ErrorBoundary></StrictMode>);