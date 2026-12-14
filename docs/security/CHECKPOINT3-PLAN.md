# Security checkpoint 3: plan for the owner's approval

Written Dec 14, 2026. Nothing in this plan is built yet. It follows the design (`docs/permissions/PERMISSIONS-DESIGN.md`,
sections 4, 12, 13 and 16, with the owner's decisions 5 and 6 of Dec 14) and builds on checkpoint 2, which is live
(c29a72e): the permission list and route rules in code, roles in the database, the Access review page and shadow mode.

## In one paragraph

Checkpoint 3 lets the new access rules take over, **one person at a time, when you say so, and reversibly**. It
replaces today's Users page with one built on roles and exceptions, adds the full Roles page and a security history
page, and makes every access change reach every device on the next click. Deploying it changes nothing for anyone:
the switch starts at Off, and today's checks keep deciding until you switch a person over.

**Example.** You switch Maria (Packer) over on Monday. From her next click, her menu shows only packing, shipments
and the checklist, and a page outside her role says she doesn't have access. On Tuesday you notice she also prints
labels; you add "also allow: labels" with a reason, and it works on her next click, with no sign-out. If anything
looks wrong, you switch her back and today's ticks decide for her again, at once.

## What staff will notice

- **Nothing**, until you switch them over.
- **After the switch:** their menu and pages show what their roles and exceptions give. Anything else answers "You
  don't have access to this" with the permission's name, so they can tell you exactly what's missing.
- **Admins** get what their roles give, like everyone else. The Access review page already shows each admin what
  they'd lose; you decide before switching them.

---

## 1. The switch

| Position | What decides |
| --- | --- |
| **Off** (after deploy) | Today's checks, for everyone. Shadow mode keeps comparing. |
| **Some people** | The new rules for each person you switch; today's checks for everyone else. |
| **Everyone** | The new rules for every account except the owner (who holds everything either way). |

- **A person can be switched only when their review is done:** every gain approved, every loss decided, nothing
  outdated and no conflicts on the Access review page. The page refuses otherwise and says what's missing.
- **What the new rules decide:** for a switched person, the rule of each route (all of, any of, area switches,
  conditions read from the request) replaces today's ticks and today's admins-only gates for that route.
- **What still checks on top, until later checkpoints:** checks today's code makes *inside* an action (for example
  "only admins may submit the checklist a second time", "only the owner resets two-step sign-in") keep running. They
  can only refuse more, never allow more. Purchasing's areas and audiences and the Operating Expenses list also keep
  their own checks until checkpoint 6. So for a switched person, access is the new rules **and** those checks.
- **A route with no rule is refused** for a switched person (fail closed). There are none today; the test from
  checkpoint 2 keeps it that way, and the server checks again at start-up.
- **If the new check itself fails** (for example the database doesn't answer), a switched person's request is
  refused with "try again", never let through, and the failure shows on the page. Falling back to today's ticks would
  be wrong once they are out of date.
- **Shadow mode carries on in both directions:** for people not switched, as now; for switched people, it compares
  the other way round (the new rules decide, today's checks are compared), so a difference still shows.
- **Undo:**
  - switch one person, or everyone, back from the page, at once, with no deploy;
  - `ACCESS_ENFORCE=off` in the backend environment forces everyone back to today's checks, whatever the page says
    (needs a restart).
- **Today's ticks stay untouched by the new pages.** Today's tick editor keeps working for people not yet switched
  (question 3) and is read-only for switched people. The ticks are what decides if you switch someone back. They are
  removed in a later checkpoint, after at least two quiet weeks on "Everyone" and a backup.

## 2. Users page (replaces today's)

- **List:** name, roles, exceptions, active or turned off, two-step sign-in, last active, switched over yes or no.
- **One person:**
  - roles, with optional start and end dates;
  - "also allow" and "never allow" exceptions, with reasons and optional dates;
  - **what they can do**, by module, in plain words, built from the same engine that decides;
  - a **preview before every save**: "after this change Maria gains labels, loses nothing";
  - their sessions (as today) and their history;
  - edit details, set a new password (as today), turn off, delete;
  - reset two-step sign-in (owner only, as today).
- **Who may do what** (decision 6):
  - **You:** everything.
  - **People with "Add people, edit them, turn them off"** (Operations Manager): they add people, who start with No
    Access, and act only on accounts whose whole access is within what they may give. At the start nobody but you
    may give anything, so in practice they add people and manage accounts that have No Access. You can give one person
    a list of roles later, on their page (grant authority).
  - Nobody changes their own roles, exceptions, status or two-step sign-in requirement; nobody acts on the owner.
    Every check runs inside the database transaction, so two people acting at once can't combine changes past these
    limits.
- Changes that give access ask for a recent second step (as on the Access review page today) for people who have
  two-step sign-in set up. Two-step sign-in stays optional for everyone.

## 3. Roles page

- Make, copy, rename and describe roles; change their permissions with a **preview of who gains and who loses**;
  retire a role once nobody holds it; each role's version history.
- **Only you** edit roles (design rule 8), as decided. Owner-controlled and admin permissions are marked, and roles
  holding them can never be in anyone's grant authority.

## 4. Changes reach every device at once

- Each person gets an `accessVersion` number, raised in the same transaction as any change that can alter their
  access (their roles, their exceptions, a role's contents, turning them off).
- The server keeps each person's access per `accessVersion`, so the next request on any server process uses the new
  access. Temporary roles and exceptions end at their exact time, cached or not.
- The screens reload access after any refusal and when the window gets focus. The menu reads the same answer it reads
  today (`/auth/permissions`), built from the new access for switched people, so today's screens keep working.

## 5. Security history page (owner)

Everything already recorded since checkpoint 1 (sign-ins, two-step sign-in, sessions, access changes, the Access
review), with filters by person, kind of event and date, and the result of the chain check that shows whether any row
was changed outside the app.

## 6. Not in checkpoint 3 (later checkpoints, as planned)

| What | When |
| --- | --- |
| "Admins only" checks inside actions and admin-only buttons on screens become permissions | 4 |
| Record-level rules such as "only tickets assigned to me" become rules | 4 |
| Hiding sensitive fields (costs, money, bank details, customer details) | 5 |
| Purchasing audiences and Operating Expenses into the central system | 6 |
| Supervisor PINs | 7 |
| Required two-step sign-in | not planned; stays optional |
| Password reset by one-time link | later; today's way stays, under the rules in section 2 |

## 7. Database changes (all additive, with working undo)

| Change | Holds |
| --- | --- |
| `Users.accessVersion` (new column, default 0) | the access version above |
| `accessEnforcement` (new table) | who is switched over: person, since when, by whom, reason; ended rows kept |
| `accessGrantAuthority` (new table) | which roles a person may give, by whom, when (empty at the start) |
| `accessRoles.retiredAt`, `retiredBy` (new columns) | retired roles |
| `accessSettings` row `enforceMode` (`off` at deploy) | Off, Some people or Everyone |

Today's tables (`Users.role`, `Permissions`, `UserPermissions`, `opexAccess`, Purchasing's) are not changed.

## 8. Tests (all run and passing before I report it ready)

- **Every route as a switched No Access person:** every one answers 401 or 403, except the public list.
- **Every permission:** a switched person holding only that permission (and what it needs) can use its routes and is
  refused a sample of others.
- **Escalation:** the containment rule directly and indirectly (role assignment, exceptions, edit, password, turn off,
  delete, sessions), changing one's own access, acting on the owner, non-owners editing roles or giving grant
  authority, two people acting at the same moment.
- **The switch:** one person on and off in the middle of a session; everyone on and off; `ACCESS_ENFORCE=off`; a
  person whose review isn't done can't be switched; a route with no rule is refused; a failing check refuses.
- **Changes on the next click:** on two server processes started side by side; temporary access ending under cache.
- **Today's checks unchanged** for people not switched: the whole existing suite (665 backend, 153 browser tests) passes.
- **Browser tests:** the Users and Roles pages, the preview, switching one person and seeing their menu change,
  switching back, the security history page.
- **Restored-production rehearsal:** on a copy of production, the migration, switching everyone on, every real
  person's new access equal to what you approved on the Access review page, and switching back.
- **Before the deploy,** as agreed for checkpoint 2: your review of the shadow results, and my separate tests of the
  routes nobody used during the shadow week and of the sensitive ones.

## 9. Order of work

1. Build on a new branch from the production commit; all tests above.
2. Rehearsal on a production copy; report with test results, limitations, migration, deploy and rollback steps.
3. Your approval, then deploy with the switch at **Off**: nothing changes.
4. You switch **yourself plus one person** first, then others as their reviews finish, then **Everyone**.
5. After two quiet weeks on Everyone, a later checkpoint retires today's ticks (after a backup).

## 10. Questions for you before I build (all answered Dec 14)

1. ~~Switching person by person or everyone at once~~. Decided Dec 14: **person by person**, as planned.
2. ~~The "Administrator" setting for switched people~~. Decided Dec 14: **kept per person, as it is**. Roles decide
   which pages a switched person opens; on those pages, the checks inside actions that ask "is this an
   Administrator?" (dating a payment in the past, the vendor price saved with an inbound, a second checklist, reopening
   any ticket) still follow the setting until checkpoint 4 replaces them with permissions. The owner takes it off a
   person on the Users page when wanted; only the owner makes someone an Administrator.
3. ~~Today's ticks while people are being switched~~. Decided Dec 14: **today's tick editor keeps working for people
   not yet switched**; it is read-only for switched people, and for everyone once the switch is on Everyone (kept
   visible for reference and as the fallback when someone is switched back).
