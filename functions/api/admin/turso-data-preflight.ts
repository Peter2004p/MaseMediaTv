import { json } from "../auth/_shared";

// This legacy comparison requires the deleted D1 source and is intentionally disabled.
export const onRequestGet = async () => json({
  ok: false,
  service: "turso-data-preflight",
  status: "source-database-unavailable",
  note: "D1 is no longer available for row-count comparison. No database was contacted and no records were changed."
}, 410);
