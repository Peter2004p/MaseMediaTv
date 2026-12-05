import { json } from "../auth/_shared";

// The old copier required live D1 records. It is intentionally disabled after
// D1 removal so it cannot report a misleading successful migration.
const unavailable = () => json({
  ok: false,
  service: "turso-data-migrate",
  status: "source-database-unavailable",
  note: "D1 is no longer available as a migration source. No records were copied, overwritten, or deleted. Restore from a verified export or backup before attempting data recovery."
}, 410);

export const onRequestGet = unavailable;
export const onRequestPost = unavailable;
