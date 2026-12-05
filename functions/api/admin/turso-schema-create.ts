import { json } from "../auth/_shared";

// D1 was removed from the Cloudflare account. The former D1-sourced schema
// copier must not be used to initialize production Turso from an unavailable source.
export const onRequestPost = async () => json({
  ok: false,
  service: "turso-schema-create",
  status: "source-database-unavailable",
  note: "The D1 source database is no longer available. No schema or application records were changed. A reviewed schema baseline and backup recovery must be confirmed before initializing production Turso."
}, 409);
