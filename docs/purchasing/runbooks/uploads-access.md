# Who uses /uploads? (14-day check before closing it, R1.1)

From the day this release is deployed, the backend counts every request to `/uploads`. Container logs vanish
at each redeploy, so the counts go into the table `uploadsAccessDaily` (migration 050). There is one row per
day, folder, referring website, kind of client and result.

Each row records:

- the folder under `/uploads`;
- the host name of the page that linked the file;
- a client label: `browser`, a bot's name such as `googlebot`, or a tool's name such as `curl`;
- the result: `2xx` served, `3xx` not modified, `4xx` missing or refused;
- one example path.

It never records IP addresses, user ids, query strings or full referring URLs. A file link opened from the app
carries no sign-in, so the referring website is the best signal of "our own pages" versus "somewhere else".

## Reading it after 14 days

```sql
SELECT folder, refererHost, agent, statusClass,
       SUM(requests) AS requests, MIN(day) AS firstDay, MAX(day) AS lastDay, MAX(examplePath) AS example
  FROM inventory.uploadsAccessDaily
 WHERE day >= CURDATE() - INTERVAL 14 DAY
 GROUP BY folder, refererHost, agent, statusClass
 ORDER BY requests DESC;
```

| What you see | Meaning | What closing /uploads needs |
| --- | --- | --- |
| `refererHost` is the Inventoz frontend, agent `browser` | Staff opening files in the app | The app opens files through a signed-in route (R1.1 plan) |
| `refererHost` is a marketplace (ebay, tiktok, whatnot…) or `(none)` with a marketplace bot as agent | A listing points straight at our image | Move those images, or keep that folder public |
| `googlebot`, `bingbot`, other bots | Search engines found the links | Nothing; they stop when the links stop working |
| `(none)` + `browser` | Someone opened a saved or shared link | Check `example`; usually fine to close |
| folder `.purchasing-private`, `4xx` | Someone tried a private document's address | Refused already; worth noting |

## Switches

`UPLOADS_ACCESS_COUNTS=off` in the backend's environment stops the counting. The counts are written once a
minute, so up to a minute is lost at a restart. If the backend starts before `npm run migrate`, the counts
wait in memory and are written once the table exists.
