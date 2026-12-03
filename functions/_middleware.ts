interface Env {
  DB: D1Database;
  // Set this Pages environment variable to "on" only during the final,
  // coordinated data-copy window. It is OFF when unset.
  MASENET_MAINTENANCE_MODE?: string;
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

// These endpoints remain reachable during maintenance because each handler
// independently enforces owner/admin authentication. All other API and page
// requests receive the maintenance response.
const MAINTENANCE_API_EXEMPT_PATHS = new Set([
  "/api/admin/turso-schema-check",
  "/api/admin/turso-schema-create",
  "/api/admin/turso-data-preflight",
  "/api/admin/turso-data-migrate",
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
  const maintenanceMode = ["1", "true", "on"].includes(
    (env.MASENET_MAINTENANCE_MODE || "").trim().toLowerCase()
  );
  const url = new URL(request.url);
  if (maintenanceMode) {
    // Only explicitly listed migration diagnostics may pass through; their
    // route handlers still perform owner authentication before returning data.
    // The private admin portal shell is safe to serve during maintenance.
    // Its inventory endpoint is GET-only here and independently requires the owner session.
    if (["GET", "HEAD"].includes(request.method.toUpperCase()) && MAINTENANCE_OWNER_READ_PATHS.has(url.pathname)) {
      return next();
    }
    if (url.pathname === "/api/admin/media-vault-assets" && request.method.toUpperCase() === "GET") {
      return next();
    }
    if (url.pathname.startsWith("/api/") && MAINTENANCE_API_EXEMPT_PATHS.has(url.pathname)) {
      return next();
    }
    return maintenanceResponse(request);
  }
  if (!url.pathname.startsWith("/api/")) return next();

  const token = sessionCookie(request);
  if (!token) return next();

  try {
    const session = await env.DB.prepare(
      "SELECT u.email FROM site_user_sessions s JOIN site_users u ON u.id=s.user_id WHERE s.id_hash=? AND s.expires_at>datetime('now')"
    ).bind(await sha256(token)).first<{ email: string }>();

    // Google users and unrelated cookies keep their existing API behavior.
    if (!session?.email?.startsWith("telegram-")) return next();

    const chatId = session.email.slice("telegram-".length).replace(/@telegram\.local$/, "");
    if (!/^\d+$/.test(chatId)) return json({ error: "Telegram account session is invalid." }, 401);

    if (REVERIFICATION_EXEMPT_PATHS.has(url.pathname)) return next();

    await env.DB.prepare("CREATE TABLE IF NOT EXISTS telegram_access_reviews (chat_id TEXT PRIMARY KEY,status TEXT NOT NULL DEFAULT 'clear',reason TEXT NOT NULL DEFAULT '',flagged_at TEXT,deadline_at TEXT,updated_at TEXT NOT NULL DEFAULT (datetime('now')))").run();
    const review = await env.DB.prepare(
      "SELECT status,deadline_at FROM telegram_access_reviews WHERE chat_id=?"
    ).bind(chatId).first<{ status: string; deadline_at: string | null }>();

    if (!review || !["warning", "restricted", "submitted"].includes(review.status)) return next();

    let status = review.status;
    if (["warning", "submitted"].includes(status) && review.deadline_at) {
      await env.DB.prepare(
        "UPDATE telegram_access_reviews SET status='restricted',updated_at=datetime('now') WHERE chat_id=? AND status IN ('warning','submitted') AND datetime(deadline_at)<=datetime('now')"
      ).bind(chatId).run();
      const latest = await env.DB.prepare(
        "SELECT status FROM telegram_access_reviews WHERE chat_id=?"
      ).bind(chatId).first<{ status: string }>();
      status = latest?.status || status;
    }

    if (status === "restricted") {
      return json({
        error: status === "restricted"
          ? "This MaseNet account is restricted pending manual approval of a genuine replacement screenshot."
          : "This account is under YouTube re-verification. Submit a genuine replacement screenshot and wait for manual approval.",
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
};
