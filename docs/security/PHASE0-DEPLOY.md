# Phase 0 security fixes: what changes and how to deploy

Branch `security/phase0`, built on `production` at `6521cb8`. One database change (migration
`20261213_security_010_fulfillment_edit.js`). Nothing in Purchasing, Operating Expenses or the Invoice Tracker's
invoice entry changes.

## What changes for people

| Who | What they'll notice |
| --- | --- |
| Everyone | "Invalid email or password" for any failed sign-in (it used to say which one was wrong). |
| Everyone, admins included | Signed out after 30 minutes without mouse or keyboard (admins used to be exempt). The server also ends a session after 60 minutes with no request, and 16 hours after sign-in, so everyone signs in once a day. After the deploy, anyone who signed in more than 16 hours ago signs in again. |
| Everyone | Logging out ends the session on the server: the browser's old token stops working at once. |
| Admins | Users page → Active Sessions has an **End** button: that computer is signed out on its next click. |
| People with "edit users" who aren't admins | They can't make anyone an admin, can't touch an admin's account, can't change their own access, and can only give permissions they have. Every account change is now recorded in Logs. |
| Packers | Nothing. Scanning, linking, unlinking and closing TikTok and Whatnot shipments now need "edit" on that fulfillment page. The database change gives "edit" to everyone who has "view" today. Untick "edit" later for anyone who should only look. |
| Invoice Tracker users | **Add Payment**, **Mark Paid** and removing a payment now also need Purchasing's "Payments: record payments" permission, like Purchasing's own payment screen. Check A below lists who loses the buttons. |
| Anyone opening a file by its address | `/uploads` answers "not found". Files open from their screens, as before. |
| The public HBA site | Nothing visible. Its visit counter and new-arrivals form are limited per visitor, and overall per minute. |

Under the hood: routes that changed eBay, stock, listings and the audit log without a sign-in now need one (admins
only for the eBay ones). The login limit can't be dodged by faking an address. The fallback database password is gone
from the code.

## Before you deploy (read-only checks, 10 minutes)

**A. Who loses the Invoice Tracker payment buttons.** These people have "invoice tracker edit" but not "record
payments". If any of them should keep recording payments, tick **Payments: record payments and allocate them** for
them on the Users page after the deploy.

```sql
USE inventory;
SELECT u.id, u.username, u.name, u.role, u.isActive
  FROM inventory.Users u
 WHERE u.role <> 'admin'
   AND EXISTS (SELECT 1 FROM inventory.UserPermissions up JOIN inventory.Permissions p ON p.id = up.permissionId
                WHERE up.userId = u.id AND up.allowed = 1 AND p.`key` = 'invoiceTracker.edit')
   AND NOT EXISTS (SELECT 1 FROM inventory.UserPermissions up JOIN inventory.Permissions p ON p.id = up.permissionId
                    WHERE up.userId = u.id AND up.allowed = 1 AND p.`key` = 'payments.record')
 ORDER BY u.username;
```

**B. Who gets "edit" on the fulfillment pages** (everyone with "view" today; nothing else changes for them).

```sql
USE inventory;
SELECT u.id, u.username, u.role, p.`key` AS hasNow,
       CASE WHEN EXISTS (SELECT 1 FROM inventory.UserPermissions x JOIN inventory.Permissions pe ON pe.id = x.permissionId
                          WHERE x.userId = u.id AND x.allowed = 1
                            AND pe.`key` = REPLACE(p.`key`, '.view', '.edit')) THEN 'already has edit'
            ELSE 'gets edit' END AS whatChanges
  FROM inventory.Users u
  JOIN inventory.UserPermissions up ON up.userId = u.id AND up.allowed = 1
  JOIN inventory.Permissions p ON p.id = up.permissionId
 WHERE u.role <> 'admin' AND p.`key` IN ('tiktokFulfillment.view', 'whatnotFulfillment.view')
 ORDER BY u.username, p.`key`;
```

**C. The `/uploads` counts** (the R1.1 check): the last query in `docs/security/PHASE0-ACCESS-REVIEW.md` section 6.
If a folder that isn't financial is used from outside the app (a marketplace listing or the public site), add
`UPLOADS_PUBLIC_FOLDERS=<folder name>` to the backend's environment before deploying. The four financial folders and
loose files can't be reopened that way.

**D. Was anything misused?** Run `docs/security/PHASE0-ACCESS-REVIEW.md` sections 1 to 6 and tell me what you find.
This can also be done after the deploy.

## Deploy (owner, about 30 minutes, at a quiet time)

Same steps as earlier releases.

1. **Snapshot** the database (RDS → Snapshots → Take snapshot, name `inventoz-before-security-phase0-<date>`), and
   wait until it is Available.
2. **Push** (the commands are in the chat message that came with this branch).
3. **Backend**: deploy and wait for the logs. Expected:
   `Schema guard: schema NOT current: 1 pending migration(s): 20261213_security_010_fulfillment_edit.js`. The number
   must be 1. Until step 4, people with only "view" on a fulfillment page can't scan, and Purchasing pages say they
   are being updated, so go straight on.
4. **Database change**: backend Console → `npx sequelize-cli db:migrate:status` (exactly one `down`, the file above) →
   `npm run migrate` → `npx sequelize-cli db:migrate:status` (every line `up`).
5. **Restart** the backend. Logs: `Schema guard: schema current`.
6. **Frontend**: deploy, then reload the site with Ctrl+F5.

Optional settings (backend environment; leave unset for the defaults): `SESSION_IDLE_MINUTES` (60),
`SESSION_MAX_HOURS` (16), `UPLOADS_PUBLIC_FOLDERS` (none). The screens' idle logout stays
`VITE_IDLE_TIMEOUT_MINUTES` (30) on the frontend.

## After the deploy (10 minutes)

1. In PowerShell, three read-only checks. Each prints the status code:
   - `curl.exe -s -o NUL -w "%{http_code}" "https://inventoz-backend.lprpnx.easypanel.host/listings/bySku?sku=TEST"`
     must print **401**.
   - `curl.exe -s -o NUL -w "%{http_code}" "https://inventoz-backend.lprpnx.easypanel.host/productDetails/bySku?sku=TEST"`
     must print **401**.
   - `curl.exe -s -o NUL -w "%{http_code}" "https://inventoz-backend.lprpnx.easypanel.host/uploads/pricelists/"`
     must print **404**.
2. Sign in. The message for a wrong password is "Invalid email or password".
3. Sign in on a second browser. Users page → Active Sessions → **End** the second one; in that browser, the next click
   goes to the sign-in page.
4. A packer scans one TikTok or Whatnot item as usual.
5. Open one invoice in the Invoice Tracker: its file and payment proofs still open; as admin, **Add Payment** is
   still there.
6. Product page as admin: the eBay buttons still work (try **Out of Stock** only on a product that really is).
7. For each person from check A who should keep recording payments: tick "Payments: record payments" for them.

## If something goes wrong

- Redeploy the previous version (`6521cb8`) from Easypanel's deployment history for the backend and the frontend, or
  ask me for the steps. The old code ignores the "edit" permissions the database change added, so the database change
  can stay.
- Only if you want the database change gone too: backend Console → `npm run migrate:undo` while the newest migration
  is this one. It removes exactly the "edit" permissions it added (it recorded who got them).

## Things only you can do

- **The database password that was written in the code.** `backend/models/index.js` and
  `backend/scripts/updateAdminRole.js` had the same fallback password for `root` on `127.0.0.1` (the value isn't
  repeated here). It is still in git history. If that password is used anywhere (your computer's MySQL, any server or
  account), change it there.
- **The four price and stock spreadsheets committed in `backend/uploads`** are removed from git by the commit (they stay
  on disk and on the server's uploads volume). They remain in git history; if they matter, tell me and we look at
  rewriting history.
