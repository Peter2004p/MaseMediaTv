# MaseNet Control Center — first stage

Isolated admin frontend served at /admin-portal/ on the existing MaseNet origin.

- Uses the existing same-origin owner-only GET /api/admin/media-vault-assets endpoint.
- No new authentication system, D1 schema, or media mutations.
- Requires an existing owner session on this same origin.
- Shows the complete API inventory with client-side search, status filters, and 100-row presentation pages. This is not a 100-file inventory cap.
- Read-only first stage. Approval and management actions stay in the existing dashboard until API contracts and end-to-end behavior are verified.
- A separate hostname is deferred until cross-origin sessions and CSRF protections are properly implemented and tested.
- Do not remove the existing dashboard during this stage.