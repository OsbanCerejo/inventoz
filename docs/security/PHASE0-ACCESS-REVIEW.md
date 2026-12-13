# Phase 0: was anything misused? (read-only checks)

These queries look for signs that the holes fixed in Phase 0 were used by someone who shouldn't have. They only read.
A hole existing doesn't mean it was used, and a row here doesn't prove misuse: each section says what a row means and
what an innocent explanation looks like.

**What can't be checked.** Most of the open routes left no record when they were used:

- eBay price and quantity changes (`/ebayAPI/updateQuantity`, `/updatePrice`): nothing is saved on our side.
  eBay's own revision history for a listing (Seller Hub) is the only record.
- Reading product details and the Sephora lookup: reads leave no trace.
- Listing quantities changed through `/listings`: no history is kept, and order processing changes them too.
- Server request logs: the container's logs are lost at every redeploy, so they don't go back far enough.

Run each block in MySQL Workbench on the production database. They change nothing.

## 1. Who can manage accounts today

Admins, then everyone else who holds a "users" permission. Anyone you don't recognise here is the first thing to look
at.

```sql
USE inventory;
SELECT id, name, username, email, role, isActive, createdAt, updatedAt
  FROM inventory.Users
 WHERE role = 'admin'
 ORDER BY createdAt;
```

```sql
USE inventory;
SELECT u.id, u.username, u.role, u.isActive,
       GROUP_CONCAT(p.`key` ORDER BY p.`key` SEPARATOR ', ') AS userPermissions
  FROM inventory.Users u
  JOIN inventory.UserPermissions up ON up.userId = u.id AND up.allowed = 1
  JOIN inventory.Permissions p ON p.id = up.permissionId AND p.resource = 'users'
 WHERE u.role <> 'admin'
 GROUP BY u.id, u.username, u.role, u.isActive
 ORDER BY u.username;
```

Role changes were never recorded before Phase 0, so when someone became an admin can't be known. If an admin here
surprises you, compare their sign-ins in section 5.

## 2. Permission changes, and who made them

Every save on the Users page's permission screen was logged. Look for rows where `changedByRole` isn't admin, or
`changedBy` is the same person as `targetUserId` (someone changing their own access).

```sql
USE inventory;
SELECT l.timestamp, l.userId AS changedBy, cb.username AS changedByName, cb.role AS changedByRole,
       l.entityId AS targetUserId, t.username AS targetName,
       JSON_EXTRACT(l.metaData, '$.changedCount') AS ticksSent,
       CASE WHEN cb.role <> 'admin' THEN 'changed by someone who is not an admin'
            WHEN l.userId = l.entityId THEN 'changed their own permissions'
            ELSE '' END AS concern
  FROM inventory.Logs l
  LEFT JOIN inventory.Users cb ON cb.id = l.userId
  LEFT JOIN inventory.Users t ON t.id = l.entityId
 WHERE l.type = 'User Permission'
 ORDER BY l.timestamp DESC;
```

## 3. Audit entries that may have been made up

`/logs/addLog` accepted any entry from anyone, in anyone's name, with any date. Only the Add Product and Edit Product
screens used it; their entries for product details and listings came only through it. A row here is one of those
entries with no named person, a person who doesn't exist, a date far from when it was really saved, or (from March 22,
2026, when sign-ins started being recorded) a person who wasn't signed in at that moment.

Innocent explanation: a computer whose clock was wrong gives "date differs"; a session that ended without a logout
can look like "not signed in" if the entry came over an hour after the last click.

```sql
USE inventory;
SELECT l.id, l.timestamp, l.createdAt, l.action, l.entityType, l.entityId AS sku, l.userId, u.username,
       CASE
         WHEN l.userId IS NULL OR l.userId = '' THEN 'no person named'
         WHEN u.id IS NULL THEN 'the person named does not exist'
         WHEN ABS(TIMESTAMPDIFF(MINUTE, l.timestamp, l.createdAt)) > 10 THEN 'its date differs from when it was saved'
         WHEN l.createdAt >= '2026-03-22' AND NOT EXISTS (
                SELECT 1 FROM inventory.UserSessions s
                 WHERE s.userId = u.id
                   AND s.loginAt <= l.createdAt + INTERVAL 1 MINUTE
                   AND COALESCE(s.logoutAt, s.lastSeenAt + INTERVAL 60 MINUTE) >= l.createdAt - INTERVAL 1 MINUTE)
           THEN 'that person was not signed in then'
         ELSE NULL
       END AS concern
  FROM inventory.Logs l
  LEFT JOIN inventory.Users u ON u.id = l.userId
 WHERE l.type = 'Product' AND l.entityType IN ('product_details', 'listings')
HAVING concern IS NOT NULL
 ORDER BY l.createdAt DESC;
```

## 4. eBay orders pulled in after the automatic sync stopped

The automatic eBay order sync stopped in mid-August 2025. After that, only the open `/ebayOrders/sync` address could
add or update eBay orders, and each one lowered stock. Rows here mean it was called. Innocent explanation: someone on
the team opened that address on purpose, or a restart briefly ran the old job.

```sql
USE inventory;
SELECT DATE(GREATEST(createdAt, updatedAt)) AS day,
       SUM(createdAt >= '2025-08-14') AS ordersAdded,
       SUM(createdAt < '2025-08-14') AS ordersUpdated,
       MIN(GREATEST(createdAt, updatedAt)) AS firstAt, MAX(GREATEST(createdAt, updatedAt)) AS lastAt
  FROM inventory.EbayOrders
 WHERE createdAt >= '2025-08-14' OR updatedAt >= '2025-08-14'
 GROUP BY DATE(GREATEST(createdAt, updatedAt))
 ORDER BY day;
```

## 5. Sign-ins from unexpected places

Each person's sign-ins by place (since March 21, 2026). A country or city that doesn't fit someone is worth a
question; locations come from the address and are approximate.

```sql
USE inventory;
SELECT u.username, u.role, s.geoCountry, s.geoRegion, s.geoCity,
       COUNT(*) AS signIns, MIN(s.loginAt) AS firstSignIn, MAX(s.loginAt) AS lastSignIn
  FROM inventory.UserSessions s
  JOIN inventory.Users u ON u.id = s.userId
 GROUP BY u.username, u.role, s.geoCountry, s.geoRegion, s.geoCity
 ORDER BY u.username, signIns DESC;
```

## 6. Financial files opened by their address

Since Dec 4, 2026 every request to `/uploads` is counted. No screen links to these files by address, so a served
(`2xx`) request for a financial folder means someone opened a file directly. Innocent explanation: someone on the team
opened a saved link (the referring site is then usually empty and the client a browser).

```sql
USE inventory;
SELECT day, folder, refererHost, agent, requests, examplePath
  FROM inventory.uploadsAccessDaily
 WHERE statusClass = '2xx'
   AND folder IN ('invoice-payment-proofs', 'invoice-tracker-attachments', 'sales-invoices', 'pricelists', '(root)')
 ORDER BY day, requests DESC;
```

The full picture of what uses `/uploads` (the R1.1 check; `docs/purchasing/runbooks/uploads-access.md`). Any folder
that isn't financial and is used by a marketplace or by the public site can be kept open with
`UPLOADS_PUBLIC_FOLDERS` after the deploy:

```sql
USE inventory;
SELECT folder, refererHost, agent, statusClass,
       SUM(requests) AS requests, MIN(day) AS firstDay, MAX(day) AS lastDay, MAX(examplePath) AS example
  FROM inventory.uploadsAccessDaily
 WHERE day >= CURDATE() - INTERVAL 14 DAY
 GROUP BY folder, refererHost, agent, statusClass
 ORDER BY requests DESC;
```

## What to do with what you find

- Nothing unusual: write "Phase 0 review: nothing found" with the date in the deploy notes.
- An admin or a "users" permission you don't recognise: turn the account off on the Users page, then ask me.
- Made-up audit entries or unexpected eBay order syncs: note the dates and SKUs; check those products' stock against a
  count.
- Financial files opened from outside: note the paths; we look at who could have had the links.
