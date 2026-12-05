import { withRouteDatabase } from "../../../_shared/turso-runtime.ts";
import { Env, json, sha256 } from "../_shared";
type AuthEnv = Env & { GOOGLE_CLIENT_ID?: string; GOOGLE_CLIENT_SECRET?: string };
const randomHex = () => { const b = new Uint8Array(32); crypto.getRandomValues(b); return [...b].map(x => x.toString(16).padStart(2,"0")).join(""); };
export const onRequestGet: PagesFunction<AuthEnv> = async ({ request, env }) => withRouteDatabase(env, async ({ db }) => {
  let stage = "callback_start";
  try {
  const url = new URL(request.url);
  if (!env.GOOGLE_CLIENT_ID || !env.GOOGLE_CLIENT_SECRET) return json({ error: "Google sign-in is not configured." }, 503);
  const code = url.searchParams.get("code"), state = url.searchParams.get("state");
  const match = request.headers.get("Cookie")?.match(/(?:^|;\s*)masetv_oauth_state=([^;]+)/);
  if (!code || !state || !match || decodeURIComponent(match[1]) !== state) return json({ error: "Sign-in state expired. Please try again." }, 400);
  const redirectUri = url.origin + "/api/auth/google/callback";
  const nativeRequested = request.headers.get("Cookie")?.split(";").some(item => item.trim() === "masetv_oauth_native=1") === true;
  const completeNativeSignIn = async (sessionToken: string, cookieName: "masetv_session" | "masetv_user_session", maxAge: number) => {
    const codeBytes = new Uint8Array(32);
    crypto.getRandomValues(codeBytes);
    const code = [...codeBytes].map(x => x.toString(16).padStart(2, "0")).join("");
    await db.prepare("CREATE TABLE IF NOT EXISTS native_auth_codes (code_hash TEXT PRIMARY KEY, session_token TEXT NOT NULL, cookie_name TEXT NOT NULL, expires_at TEXT NOT NULL, created_at TEXT NOT NULL DEFAULT (datetime('now')))").run();
    await db.prepare("INSERT INTO native_auth_codes (code_hash,session_token,cookie_name,expires_at) VALUES (?,?,?,datetime('now','+2 minutes'))").bind(await sha256(code), sessionToken, cookieName).run();
    const headers = new Headers({ Location: "tv.masemedia.masenet://auth?code=" + code });
    headers.append("Set-Cookie", "masetv_oauth_state=; HttpOnly; Secure; SameSite=Lax; Path=/api/auth/google; Max-Age=0");
    headers.append("Set-Cookie", "masetv_oauth_native=; HttpOnly; Secure; SameSite=Lax; Path=/api/auth/google/callback; Max-Age=0");
    return new Response(null, { status: 302, headers });
  };

  stage = "google_token_exchange";
  const tokenRes = await fetch("https://oauth2.googleapis.com/token", { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ code, client_id: env.GOOGLE_CLIENT_ID, client_secret: env.GOOGLE_CLIENT_SECRET, redirect_uri: redirectUri, grant_type: "authorization_code" }) });
  if (!tokenRes.ok) return json({ error: "Google sign-in could not be completed." }, 401);
  const tokenData = await tokenRes.json() as { access_token?: string };
  if (!tokenData.access_token) return json({ error: "Google did not provide a sign-in token." }, 401);
  stage = "google_profile_lookup";
  const profileRes = await fetch("https://www.googleapis.com/oauth2/v2/userinfo", { headers: { Authorization: "Bearer " + tokenData.access_token } });
  if (!profileRes.ok) return json({ error: "Google account could not be verified." }, 401);
  const profile = await profileRes.json() as { email?: string; verified_email?: boolean; name?: string; picture?: string };
  const email = (profile.email || "").toLowerCase();
  if (!profile.verified_email || !email) return json({ error: "Google could not verify this email address." }, 401);
  stage = "admin_roles_table_ensure";
  await db.prepare("CREATE TABLE IF NOT EXISTS admin_roles (email TEXT PRIMARY KEY, role TEXT NOT NULL CHECK(role IN ('owner','bulk')), created_at TEXT NOT NULL DEFAULT (datetime('now')))").run();
  const ownerEmail = (env.ADMIN_EMAIL || "").trim().toLowerCase() || "pb5089780@gmail.com";
  stage = "admin_owner_seed_check";
  const configuredOwner = await db.prepare("SELECT role FROM admin_roles WHERE lower(email)=?").bind(ownerEmail).first<{role:"owner"|"bulk"}>();
  if (configuredOwner?.role !== "owner") {
    if (configuredOwner) {
      stage = "admin_owner_seed_update";
      await db.prepare("UPDATE admin_roles SET role='owner' WHERE lower(email)=?").bind(ownerEmail).run();
    } else {
      stage = "admin_owner_seed_insert";
      await db.prepare("INSERT OR IGNORE INTO admin_roles (email,role) VALUES (?,'owner')").bind(ownerEmail).run();
    }
  }
  stage = "admin_role_select";
  const roleRow = await db.prepare("SELECT role FROM admin_roles WHERE lower(email)=?").bind(email).first<{role:"owner"|"bulk"}>();
  if (roleRow) {
    stage = "admin_session_create";
    const adminId = await sha256("masetv-google-admin:" + email);
    await db.prepare("INSERT INTO admins (id,email) VALUES (?,?) ON CONFLICT(email) DO NOTHING").bind(adminId,email).run();
    const admin = await db.prepare("SELECT id FROM admins WHERE email=?").bind(email).first<{id:string}>();
    if (!admin) return json({ error: "Admin session could not be created." }, 500);
    const session = randomHex();
    await db.prepare("INSERT INTO admin_sessions (id_hash,admin_id,expires_at) VALUES (?,?,datetime('now','+7 days'))").bind(await sha256(session),admin.id).run();
    if (nativeRequested) return completeNativeSignIn(session, "masetv_session", 604800);
    const headers = new Headers({ Location: url.origin + "/admin-portal/" });
    headers.append("Set-Cookie","masetv_session="+session+"; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=604800");
    headers.append("Set-Cookie","masetv_oauth_state=; HttpOnly; Secure; SameSite=Lax; Path=/api/auth/google; Max-Age=0");
    headers.append("Set-Cookie","masetv_oauth_native=; HttpOnly; Secure; SameSite=Lax; Path=/api/auth/google/callback; Max-Age=0");
    return new Response(null,{status:302,headers});
  }
  stage = "site_user_session_create";
  await db.prepare("CREATE TABLE IF NOT EXISTS site_users (id TEXT PRIMARY KEY, email TEXT NOT NULL UNIQUE, name TEXT NOT NULL DEFAULT '', picture TEXT NOT NULL DEFAULT '', provider TEXT NOT NULL DEFAULT 'google', created_at TEXT NOT NULL DEFAULT (datetime('now')), last_login_at TEXT NOT NULL DEFAULT (datetime('now')))").run();
  await db.prepare("CREATE TABLE IF NOT EXISTS site_user_sessions (id_hash TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES site_users(id) ON DELETE CASCADE, expires_at TEXT NOT NULL, created_at TEXT NOT NULL DEFAULT (datetime('now')))").run();
  const userId = await sha256("masetv-user-google:" + email);
  await db.prepare("INSERT INTO site_users (id,email,name,picture,provider,last_login_at) VALUES (?,?,?,?,'google',datetime('now')) ON CONFLICT(email) DO UPDATE SET name=excluded.name,picture=excluded.picture,last_login_at=datetime('now')").bind(userId,email,profile.name||"",profile.picture||"").run();
  const user = await db.prepare("SELECT id FROM site_users WHERE email=?").bind(email).first<{id:string}>();
  if (!user) return json({error:"Your MaseNet account could not be created."},500);
  const session=randomHex();
  await db.prepare("INSERT INTO site_user_sessions (id_hash,user_id,expires_at) VALUES (?,?,datetime('now','+30 days'))").bind(await sha256(session),user.id).run();
  if (nativeRequested) return completeNativeSignIn(session, "masetv_user_session", 2592000);
  const headers = new Headers({ Location: url.origin + "/#/home" });
  headers.append("Set-Cookie","masetv_user_session="+session+"; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=2592000");
  headers.append("Set-Cookie","masetv_oauth_state=; HttpOnly; Secure; SameSite=Lax; Path=/api/auth/google; Max-Age=0");
  headers.append("Set-Cookie","masetv_oauth_native=; HttpOnly; Secure; SameSite=Lax; Path=/api/auth/google/callback; Max-Age=0");
  return new Response(null,{status:302,headers});
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error("MaseNet Google sign-in callback failed", { stage, message: message.slice(0, 240) });
    return json({ error: "MaseNet could not complete sign-in. Please retry shortly.", code: "OWNER_SIGNIN_CALLBACK_FAILED", stage }, 500);
  }
});