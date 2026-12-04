import { withRouteDatabase } from "./_shared/turso-runtime.ts";

interface Env {
  DB: D1Database;
  // Set this Pages environment variable to "on" only during the final,
  // coordinated data-copy window. It is OFF when unset.
  MASENET_MAINTENANCE_MODE?: string;
  TURSO_URL?: string;
  TURSO_AUTH_TOKEN?: string;
  TURSO_RUNTIME_ENABLED?: string;
}

const json = (data: unknown, status = 200) =>
  Response.json(data, { status, headers: { "Cache-Control": "no-store" } });

function maintenanceResponse(request: Request): Response {
  const headers = new Headers({
    "Cache-Control": "no-store, no-cache, must-revalidate",
    "Retry-After": "300",
    "X-Robots-Tag": "noindex, nofollow",
  });
  if (new URL(request.url).pathname.startsWith("/api/")) {
    headers.set("Content-Type", "application/json; charset=utf-8");
    return new Response(JSON.stringify({
      ok: false,
      error: "MaseNet is temporarily in read-only maintenance while a database migration is verified.",
      maintenance: true,
      retryAfterSeconds: 300,
    }), { status: 503, headers });
  }

  headers.set("Content-Type", "text/html; charset=utf-8");
  return new Response(`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex,nofollow">
<title>MaseNet — Scheduled maintenance</title>
<style>
:root{color-scheme:dark;background:#080a09;color:#f4f0e8;font-family:Inter,system-ui,-apple-system,sans-serif}
*{box-sizing:border-box}body{min-height:100vh;margin:0;display:grid;place-items:center;padding:24px}
main{width:min(100%,480px);padding:36px 28px;border:1px solid #ffffff20;border-radius:24px;background:linear-gradient(145deg,#171b19,#0c0f0e);text-align:center;box-shadow:0 24px 80px #0008}
.mark{color:#d7bd88;font-size:12px;letter-spacing:.28em;font-weight:700}h1{font-size:clamp(26px,6vw,38px);margin:22px 0 12px}p{color:#b8b9b3;line-height:1.7;margin:0}small{display:block;color:#858982;margin-top:28px}
</style>
</head>
<body><main><div class="mark">MASENET</div><h1>We’ll be right back</h1><p>MaseNet is temporarily in read-only maintenance while we safely verify a database migration. Your account and library data are being preserved. Please check again shortly.</p><small>Thank you for your patience.</small></main></body>
</html>`, { status: 503, headers });
}

async function sha256(value: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

function sessionCookie(request: Request): string | null {
  for (const item of (request.headers.get("Cookie") || "").split(";")) {
    const index = item.indexOf("=");
    if (index > 0 && item.slice(0, index).trim() === "masetv_user_session") {
      try { return decodeURIComponent(item.slice(index + 1).trim()); }
      catch { return null; }
    }
  }
  return null;
}

function adminSessionCookie(request: Request): string | null {
  for (const item of (request.headers.get("Cookie") || "").split(";")) {
    const index = item.indexOf("=");
    if (index > 0 && item.slice(0, index).trim() === "masetv_session") {
      try { return decodeURIComponent(item.slice(index + 1).trim()); }
      catch { return null; }
    }
  }
  return null;
}

async function hasActiveAdminSession(request: Request, env: Env, db: D1Database): Promise<boolean> {
  const token = adminSessionCookie(request);
  if (!token) return false;
  try {
    const admin = await db.prepare(
      "SELECT a.id FROM admin_sessions s JOIN admins a ON a.id=s.admin_id JOIN admin_roles r ON lower(r.email)=lower(a.email) WHERE s.id_hash=? AND s.expires_at>datetime('now') AND r.role IN ('owner','bulk') LIMIT 1"
    ).bind(await sha256(token)).first<{ id: string }>();
    return Boolean(admin?.id);
  } catch {
    // Fail closed: database or session-check errors must not bypass maintenance.
    return false;
  }
}

// These endpoints remain reachable during maintenance because each handler
// independently enforces owner/admin authentication. All other API and page
// requests receive the maintenance response.
const MAINTENANCE_AUTH_GET_PATHS = new Set([
  // OAuth start and callback validate state, Google identity, and admin role
  // inside their handlers before creating an admin session.
  "/api/auth/google",
  "/api/auth/google/callback",
]);

const MAINTENANCE_API_EXEMPT_PATHS = new Set([
  "/api/admin/turso-schema-check",
  "/api/admin/turso-schema-create",
  "/api/admin/turso-data-preflight",
  "/api/admin/turso-data-migrate",
  // The isolated runtime smoke-test GET and POST handlers both enforce owner auth,
  // require the test-target flag, and reject any non-test Turso hostname.
  "/api/admin/turso-runtime-smoke",
  // The adapter compatibility handler independently enforces owner auth and test-database hostname checks.
  "/api/admin/turso-adapter-compatibility",
  // Read-only readiness checks; the Turso route independently requires owner auth.
  "/api/_health",
  "/api/admin/turso-check",
]);

const MAINTENANCE_OWNER_READ_PATHS = new Set([
  "/admin-portal",
  "/admin-portal/",
  "/admin-portal/index.html",
  "/admin-portal/app.js",
  "/admin-portal/styles.css",
]);

const REVERIFICATION_EXEMPT_PATHS = new Set([
  "/api/telegram/review-status",
  "/api/telegram/access-status",
  "/api/telegram/verify",
  "/api/auth/logout",
]);

export const onRequest: PagesFunction<Env> = async ({ request, env, next }) => {
  const url = new URL(request.url);
  // Temporary production-site maintenance switch. The canonical Pages
  // hostname is intentionally gated while deployment-specific preview URLs
  // remain available for validation. Remove this hostname override to reopen.
  const maintenanceMode = ["1", "true", "on"].includes(
    (env.MASENET_MAINTENANCE_MODE || "").trim().toLowerCase()
  ) || url.hostname === "masetv-cloudflare-migration.pages.dev";
  // Google OAuth start/callback validate state, identity, and admin role in
  // their own handler. A stale Telegram user cookie must not prevent an admin
  // from starting or completing sign-in when the Telegram review lookup fails.
  const oauthPath = url.pathname === "/api/auth/google" || url.pathname === "/api/auth/google/callback";
  if (!maintenanceMode && oauthPath) return next();

  // Ordinary public pages and assets do not need a database connection when
  // maintenance is off. API requests and maintenance access still use the
  // selected runtime database for session and restriction checks.
  if (!maintenanceMode && (!url.pathname.startsWith("/api/") || !sessionCookie(request))) return next();
  return withRouteDatabase(env, async ({ db }) => {
  if (maintenanceMode) {
    // Signed-in owner and bulk-admin accounts may open the admin workspace and
    // read data during maintenance. Each API handler still performs its own
    // role/owner authorization. All writes remain blocked until cutover.
    const method = request.method.toUpperCase();
    if (["GET", "HEAD"].includes(method) && await hasActiveAdminSession(request, env, db)) {
      // Authenticated admins may load any page or read endpoint, including the
      // actual dashboard route and its static assets. Writes remain blocked.
      return next();
    }
    // Permit only the Google OAuth start/callback routes so admins can renew
    // expired sessions. The handlers validate OAuth state and grant sessions
    // only to configured owner/bulk accounts; other public APIs stay blocked.
    if (["GET", "HEAD"].includes(method) && MAINTENANCE_AUTH_GET_PATHS.has(url.pathname)) {
      return next();
    }
    // Explicit migration diagnostics retain their own route-level authorization.
    if (url.pathname.startsWith("/api/") && MAINTENANCE_API_EXEMPT_PATHS.has(url.pathname)) {
      return next();
    }
    return maintenanceResponse(request);
  }
  if (!url.pathname.startsWith("/api/")) return next();

  const token = sessionCookie(request);
  if (!token) return next();

  try {
    // The review table is initialized before the joined lookup. This keeps
    // the authenticated-session and review-state check to one row-reading query.
    await db.prepare("CREATE TABLE IF NOT EXISTS telegram_access_reviews (chat_id TEXT PRIMARY KEY,status TEXT NOT NULL DEFAULT 'clear',reason TEXT NOT NULL DEFAULT '',flagged_at TEXT,deadline_at TEXT,updated_at TEXT NOT NULL DEFAULT (datetime('now')))").run();

    const session = await db.prepare(
      "SELECT u.email, r.status AS review_status, CASE WHEN r.status IN ('warning','submitted') AND r.deadline_at IS NOT NULL AND datetime(r.deadline_at)<=datetime('now') THEN 1 ELSE 0 END AS deadline_expired FROM site_user_sessions s JOIN site_users u ON u.id=s.user_id LEFT JOIN telegram_access_reviews r ON r.chat_id=CASE WHEN u.email LIKE 'telegram-%' THEN replace(substr(u.email,10),'@telegram.local','') ELSE '' END WHERE s.id_hash=? AND s.expires_at>datetime('now')"
    ).bind(await sha256(token)).first<{
      email: string;
      review_status: string | null;
      deadline_expired: number;
    }>();

    // Google users and unrelated cookies keep their existing API behavior.
    if (!session?.email?.startsWith("telegram-")) return next();

    const chatId = session.email.slice("telegram-".length).replace(/@telegram\.local$/, "");
    if (!/^\d+$/.test(chatId)) return json({ error: "Telegram account session is invalid." }, 401);

    if (REVERIFICATION_EXEMPT_PATHS.has(url.pathname)) return next();

    let status = session.review_status || "clear";
    if (session.deadline_expired === 1) {
      await db.prepare(
        "UPDATE telegram_access_reviews SET status='restricted',updated_at=datetime('now') WHERE chat_id=? AND status IN ('warning','submitted') AND datetime(deadline_at)<=datetime('now')"
      ).bind(chatId).run();
      // The joined row proves the deadline elapsed, so no follow-up SELECT is
      // needed. Enforce the restriction immediately after the update.
      status = "restricted";
    }

    if (status === "restricted") {
      return json({
        error: "This MaseNet account is restricted pending manual approval of a genuine replacement screenshot.",
        verificationRequired: true,
        reviewStatus: status,
      }, 403);
    }
    return next();
  } catch (error) {
    // Fail closed for a valid Telegram session if review state cannot be checked.
    console.error("MaseNet Telegram API restriction middleware failed:", error instanceof Error ? error.message : String(error));
    return json({ error: "MaseNet could not verify this account's access status. Retry shortly." }, 503);
  }
});
};
