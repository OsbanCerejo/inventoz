# Security checkpoint 1: what changes and how to deploy

Branch `security/checkpoint1`, built on `production` at `5463c20` (Phase 0). Deploy it only after Phase 0 is live and
migrated. One database change: migration `20261213_security_020_history_mfa_owner.js`. Design:
`docs/permissions/PERMISSIONS-DESIGN.md` (owner decisions 1 to 4, Dec 13, 2026).

What it adds:

- **A security history that can't be edited.** Sign-ins, wrong passwords, sign-outs, account changes, keys added or
  removed. Each entry carries a fingerprint of the one before, so an edit or a removal made directly in the database
  shows. A nightly check walks the whole history and emails if anything is broken. Passwords, codes, tokens and bank
  numbers are never written to it.
- **Two-step sign-in.** After the password: a security key or passkey (YubiKey, phone, computer), or a 6-digit code
  from an authenticator app, or one of 10 backup codes. Security keys only answer the real Inventoz address, so a fake
  sign-in page can't use them.
- **The owner.** One person, the owner, whose account only the owner can change, and who alone can reset someone's
  two-step sign-in. A console script is the owner's last way back in.
- **Sessions.** The sign-in token is kept in the page's memory instead of the browser's storage. Renewing a sign-in
  works only from the Inventoz app's own address. "Sign out everywhere" on the new Security page.

## What changes for people

| Who | What they'll notice |
| --- | --- |
| Everyone | Nothing at the deploy: people stay signed in. A new **Security** item in the user menu (top right) shows their own sign-in history, has **Sign out everywhere**, and lets anyone turn on two-step sign-in. |
| The owner | An **Owner** badge on the Users page. Nobody else can edit, turn off, delete or sign out the owner. A **Reset two-step sign-in** button (padlock icon) for someone who lost their key or phone. |
| Anyone who turned on two-step sign-in | Each sign-in asks for the key or a code. Changing people or access, or vendor bank details, asks **Confirm it's you** at most once every 10 minutes. |
| Admins, people managers, money, bank and customer-data people | Only after you set `MFA_ENFORCEMENT=on` (step 7 below): the next time they click anything, Inventoz asks them to set up a key or app before going on. Query B below lists exactly who. |
| Packers and warehouse staff without those permissions | Nothing, unless they choose to turn it on. |

## Before you deploy (5 minutes)

1. **Node version.** Easypanel → backend → Console: `node --version`. It must print **v20** or higher. If it prints
   v18 or lower, stop and tell me (the security key library needs Node 20).
2. **Snapshot** the database (RDS → Snapshots → Take snapshot, name `inventoz-before-security-cp1-<date>`), and wait
   until it is Available.

## Deploy (owner, about 20 minutes)

1. **Push** (the commands are in the chat message that came with this branch).
2. **Backend environment**: add these two lines (they match the built-in defaults; written out so nothing depends on
   guessing). Do **not** add `MFA_ENFORCEMENT` yet.
   - `WEBAUTHN_RP_ID=inventoz-frontend.lprpnx.easypanel.host`
   - `WEBAUTHN_ORIGINS=https://inventoz-frontend.lprpnx.easypanel.host`
   - Optional: `SECURITY_ALERT_EMAILS=<your email>` for the nightly check (without it, `PURCHASING_ALERT_EMAILS` gets it).
3. **Backend**: deploy and wait for the logs. Expected:
   `Schema guard: schema NOT current: 1 pending migration(s): 20261213_security_020_history_mfa_owner.js`. Sign-in
   works as before until step 4; Purchasing pages say they are being updated, so go straight on.
4. **Database change**: backend Console → `npx sequelize-cli db:migrate:status` (exactly one `down`, the file above) →
   `npm run migrate` → `npx sequelize-cli db:migrate:status` (every line `up`).
   - If the output says `securityAudit: triggers not created`, that's expected on some RDS settings: the database
     itself won't refuse an edit, but the fingerprints and the nightly check still show any edit. Tell me and we can
     add the database block later.
5. **Restart** the backend. Logs: `Schema guard: schema current`.
6. **Frontend**: deploy, then reload the site with Ctrl+F5. You stay signed in.

## After the deploy

**A. Who is the owner.** The database change made the Operating Expenses owner the Inventoz owner.

```sql
USE inventory;
SELECT u.id, u.username, u.name, u.email, s.mfaEnabled
  FROM inventory.userSecurity s
  JOIN inventory.Users u ON u.id = s.userId
 WHERE s.ownerSlot = 1;
```

If it shows nobody, or the wrong person: backend Console → `node scripts/set-owner.js <owner's email>`.

**Then, as the owner (15 minutes):**

1. User menu → **Security** → **Add security key**, once for each of your two keys (name them, for example "Keychain
   key" and "Spare key"). After the first, Inventoz shows 10 backup codes: print them, tick "I saved these codes", and
   keep the paper with the spare key, away from the computer.
2. Sign out and sign in again: after the password it asks for the key. Touch it.
3. **Rehearse the recovery** (recommended, 3 minutes): backend Console → `node scripts/owner-recovery.js` → type your
   email. It signs you out everywhere and prints a one-time code (works once, 15 minutes). Sign in with your password →
   **Lost your key or phone? Use a backup code** → type the code. You're in. Your keys still work.
4. Backend Console → `node scripts/verify-security-history.js`. Expected: `Security history intact: <n> entries.`
5. Turn on two-step sign-in for the **Easypanel** account and the **AWS** account too, in their own settings (owner
   decision 2).

**B. Who will be asked to set it up** once it is required. Read it before step 7 and tell me if anyone surprises you.

```sql
USE inventory;
SELECT u.id, u.username, u.name, u.role,
       CASE WHEN u.role = 'admin' THEN 'admin'
            WHEN EXISTS (SELECT 1 FROM inventory.userSecurity o WHERE o.userId = u.id AND o.ownerSlot = 1) THEN 'owner'
            WHEN EXISTS (SELECT 1 FROM inventory.opexAccess x WHERE x.userId = u.id) THEN 'Operating Expenses access'
            ELSE 'permissions' END AS why,
       (SELECT GROUP_CONCAT(p.`key` ORDER BY p.`key` SEPARATOR ', ')
          FROM inventory.UserPermissions up
          JOIN inventory.Permissions p ON p.id = up.permissionId
         WHERE up.userId = u.id AND up.allowed = 1
           AND p.`key` IN ('users.create','users.edit','users.delete','purchasingSettings.manage','payments.view',
                           'payments.record','payments.reverse','credits.record','vendorBanking.view','vendorBanking.edit',
                           'vendorBanking.approve','vendorTax.view','costs.view','purchasingDocuments.financial',
                           'invoices.create','invoices.edit','invoices.archive','invoiceTracker.view','operationsCost.view',
                           'operationsCost.edit','customerService.view','orders.view','hbaOrders.view')) AS becauseOf,
       COALESCE(s.mfaEnabled, 0) AS alreadyOn
  FROM inventory.Users u
  LEFT JOIN inventory.userSecurity s ON s.userId = u.id
 WHERE u.isActive = 1
   AND (u.role = 'admin'
        OR EXISTS (SELECT 1 FROM inventory.userSecurity o WHERE o.userId = u.id AND o.ownerSlot = 1)
        OR EXISTS (SELECT 1 FROM inventory.opexAccess x WHERE x.userId = u.id)
        OR EXISTS (SELECT 1 FROM inventory.UserPermissions up
                     JOIN inventory.Permissions p ON p.id = up.permissionId
                    WHERE up.userId = u.id AND up.allowed = 1
                      AND p.`key` IN ('users.create','users.edit','users.delete','purchasingSettings.manage','payments.view',
                                      'payments.record','payments.reverse','credits.record','vendorBanking.view',
                                      'vendorBanking.edit','vendorBanking.approve','vendorTax.view','costs.view',
                                      'purchasingDocuments.financial','invoices.create','invoices.edit','invoices.archive',
                                      'invoiceTracker.view','operationsCost.view','operationsCost.edit',
                                      'customerService.view','orders.view','hbaOrders.view')))
 ORDER BY why, u.username;
```

Once `MFA_ENFORCEMENT` is on, the Users page shows the same: the **Two-step sign-in** column says "Off: needed" for
these people. While it is off, the column only says "On" or "Off", and the Security page doesn't tell anyone they need
it.

**Owner decision, Dec 13 (after the deploy):** two-step sign-in stays optional for everyone for now. Leave
`MFA_ENFORCEMENT` out of the backend's settings. Step 7 below is for later, if that changes.

**Step 7, when everyone on that list has a key or a phone with an authenticator app:** backend environment → add
`MFA_ENFORCEMENT=on` → deploy/restart the backend. The next time each of them clicks anything, Inventoz asks them to
set up a key or app (2 minutes, shown on screen), shows their 10 backup codes, and lets them go on.

## Settings (backend environment)

| Setting | Default | What it does |
| --- | --- | --- |
| `WEBAUTHN_RP_ID` | `inventoz-frontend.lprpnx.easypanel.host` | The site name security keys are tied to (owner decision 1). |
| `WEBAUTHN_ORIGINS` | `https://inventoz-frontend.lprpnx.easypanel.host` | The page address keys answer to. |
| `MFA_ENFORCEMENT` | off | `on`: the people in query B must set it up. Off: only people who turned it on are asked. |
| `SECURITY_ALERT_EMAILS` | `PURCHASING_ALERT_EMAILS` | Who gets the email if the nightly history check finds a problem. |
| `SECURITY_HISTORY_CHECK_CRON` | `10 4 * * *` (04:10 New York time) | When the nightly check runs; `off` turns it off. |

Authenticator apps need `PURCHASING_ENCRYPTION_KEY`, already set for Purchasing (their secrets are stored encrypted).
The limits from owner decision 4 are unchanged: 30 minutes screen idle, 60 minutes server idle, 16 hours maximum.

## Someone lost their key or phone

- **Staff**: they use a backup code. If they have none left, the owner: Users page → padlock icon on their row →
  **Reset two-step sign-in**. It signs them out everywhere; they sign in with their password and set it up again.
- **The owner**: a backup code, or the spare key. If both are gone: backend Console →
  `node scripts/owner-recovery.js` (add `--new-password` to also set a new password, typed hidden). Then on the
  Security page: remove the lost keys, add new ones, make new backup codes.

## If something goes wrong

- Redeploy the previous version (`5463c20`) from Easypanel's deployment history for the backend and the frontend. The
  database change can stay: the old code doesn't use the new tables. Everyone signs in again once, with the password
  only.
- Don't undo the database change: `npm run migrate:undo` would delete the security history.
