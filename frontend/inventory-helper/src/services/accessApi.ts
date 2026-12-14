// The owner's Access review (backend core/access/router.js, mounted at /api/access). Owner only. For people not
// switched over, everything saved here is a draft and today's access settings on the Users page decide; for people
// switched over (checkpoint 3), roles and exceptions decide at once. Changes need a recent confirmation for an owner who
// uses two-step sign-in; AuthContext's axios handler asks for it and retries.
// usersAccessApi: the Users page's own calls (backend routes/Users.js, /api/users/...): roles there, for the owner and
// for people with grant authority.
import axios from "axios";
import { getServerUrl } from "../config/api";

const url = (path: string) => `${getServerUrl()}/api/access${path}`;

export interface Versions {
  catalog: string;
  policy: string;
  config: number;
}

export interface Counts {
  gains: number;
  losses: number;
  carriedOver: number;
  pending: number;
  outdated: number;
  conflicts: number;
  routesToday: number;
  routesProposed: number;
}

export interface Suggestion {
  roleId: number;
  name: string;
  covers: number;
  of: number;
  adds: number;
}

export interface PersonSummary {
  id: number;
  name: string | null;
  username: string;
  oldRole: string;
  active: boolean;
  owner: boolean;
  configured: boolean;
  complete: boolean;
  roles: { name: string; startsAt: string | null; expiresAt: string | null }[];
  exceptions: number;
  counts: Counts;
  suggestion: Suggestion | null;
  switched: boolean;
  readyToSwitch: boolean;
}

export type EnforceMode = "off" | "some" | "all";

export interface Overview {
  versions: Versions;
  draft: boolean;
  enforceMode: EnforceMode;
  shadowMode: string;
  people: PersonSummary[];
  totals: { people: number; active: number; configured: number; complete: number; pending: number; outdated: number; switched: number };
}

export interface Grant {
  id: number;
  userId: number;
  roleId: number;
  roleName: string;
  reason: string;
  grantedBy: number | null;
  grantedAt: string;
}

export interface SwitchEntry {
  id: number;
  reason: string;
  startedBy: number | null;
  startedAt: string;
  endedBy: number | null;
  endedAt: string | null;
  endReason: string | null;
}

export interface Conflict {
  key: string;
  kind: "dependencyDenied" | "dependencyMissing" | "unknownPermission" | "ownerControlled";
  needs: string[];
}

export interface Decision {
  id: number;
  key: string;
  kind: "gain" | "loss";
  decision: "approve" | "letGo";
  reason: string;
  catalogVersion: string;
  policyVersion: string;
  configVersion: number;
  decidedBy: number;
  decidedAt: string;
  outdated?: boolean;
  stale?: boolean;
}

export interface Row {
  key: string;
  label: string;
  module: string;
  category: string;
  sensitive: string | null;
  ownerControlled: boolean;
  requires: string[];
  today: "yes" | "some" | "no" | "none" | "later";
  todayRoutes: { allowed: number; total: number };
  proposed: boolean;
  sources: {
    roles: string[];
    allow: { id: number; reason: string; carriedOver: boolean; startsAt: string | null; expiresAt: string | null }[];
    deny: { id: number; reason: string; startsAt: string | null; expiresAt: string | null }[];
  };
  conflicts: Conflict[];
  status: "same" | "gain" | "loss" | "carriedOver" | "none" | "later";
  lost: string[];
  gained: string[];
  decidedByException: boolean;
  decision: Decision | null;
  needsDecision: boolean;
  routes: { route: string; today: boolean; proposed: boolean }[];
}

export interface Assignment {
  id: number;
  roleId: number;
  roleName: string;
  roleVersion: number;
  currentRoleVersion: number;
  reason: string;
  startsAt: string | null;
  expiresAt: string | null;
  assignedBy: number | null;
  assignedAt: string;
  removedAt: string | null;
  removeReason: string | null;
}

export interface AccessException {
  id: number;
  key: string;
  effect: "allow" | "deny";
  reason: string;
  carriedOver: boolean;
  startsAt: string | null;
  expiresAt: string | null;
  createdAt: string;
  revokedAt: string | null;
  revokeReason: string | null;
}

export interface HistoryEntry {
  seq: number;
  at: string;
  actorUserId: number | null;
  event: string;
  details: Record<string, unknown> | null;
  reason: string | null;
}

/** A part of a screen that stays closed: the server route behind it and the permissions it needs. */
export interface ClosedPart {
  route: string;
  needs: string[];
  onOpen: boolean;
}

export type ScreenStatus = "opens" | "partly" | "notInMenu" | "admin" | "noAccess";

/** A screen for one role or person (after switching): in the menu or not, and its closed parts. */
export interface ScreenAccess {
  id: string;
  name: string;
  menuRule: string | null;
  status: ScreenStatus;
  statusText: string;
  menuMissing: string[];
  parts: number;
  closed: ClosedPart[];
}

/** A screen a permission is used on: putting it in the menu, and/or how many parts of it. */
export interface ScreenUse {
  id: string;
  name: string;
  menu: boolean;
  parts: number;
}

export interface PersonDetail {
  versions: Versions;
  person: PersonSummary;
  rows: Row[];
  screens: ScreenAccess[];
  assignments: Assignment[];
  exceptions: AccessException[];
  decisions: Decision[];
  history: HistoryEntry[];
  roles: { id: number; name: string; assignable: boolean; version: number; retired?: boolean; tooPowerful?: string[] }[];
  draft: boolean;
  enforceMode: EnforceMode;
  grants: Grant[];
  switchHistory: SwitchEntry[];
}

export interface Change {
  key: string;
  label: string;
  module: string | null;
  sensitive: string | null;
}

export interface PersonPreview {
  person: { id: number; name: string | null };
  owner?: boolean;
  gains: Change[];
  losses: Change[];
  conflictsAfter?: number;
}

export interface RolePreview {
  role: { id: number; name: string };
  holders: number;
  people: { id: number; name: string; gains: Change[]; losses: Change[] }[];
}

export interface EnforcementView {
  ready: boolean;
  mode: EnforceMode;
  forcedOff: boolean;
  people: { id: number; userId: number; name: string | null; username: string; reason: string; startedAt: string; startedByName: string | null }[];
  health: {
    allowed: number;
    refused: number;
    failures: number;
    processes: number;
    lastSeenAt: string | null;
    errors: { process: string; lastError: string; lastSeenAt: string }[];
  } | null;
}

export interface SecurityEvent {
  seq: number;
  at: string;
  actorUserId: number | null;
  actorName: string | null;
  event: string;
  targetType: string | null;
  targetId: string | null;
  targetName: string | null;
  details: Record<string, unknown> | null;
  reason: string | null;
  ip: string | null;
}

export interface ChainCheck {
  ok: boolean;
  problem?: "missing" | "changed" | "head";
  seq?: number;
  rows?: number;
  checkedAt: string;
  ms: number;
}

/** The Users page's view of one person's access (backend service.userAccess). */
export interface UserAccess {
  person: { id: number; name: string | null; username: string; active: boolean; owner: boolean; admin: boolean };
  switched: boolean;
  enforceMode: EnforceMode;
  roles: { id: number; roleId: number; name: string; reason: string; startsAt: string | null; expiresAt: string | null; assignedAt: string; assignedByName: string | null }[];
  exceptions: { id: number; key: string; label: string; effect: "allow" | "deny"; reason: string; startsAt: string | null; expiresAt: string | null; createdByName: string | null }[];
  canDo: { module: string; label: string; permissions: { key: string; label: string; category: string; sensitive: string | null }[] }[];
  conflicts: { key: string; kind: string; needs: string[] }[];
  validUntil: string | null;
  givable: { id: number; name: string; description: string | null }[];
  youMayManage: { ok: boolean; code?: string; why?: string };
  viewerIsOwner: boolean;
  grants?: Grant[];
}

export interface PeopleAccessSummary {
  enforceMode: EnforceMode;
  people: { id: number; owner: boolean; roles: { name: string; startsAt: string | null; expiresAt: string | null }[]; exceptions: number; switched: boolean }[];
}

export interface RoleDef {
  id: number;
  name: string;
  description: string | null;
  isSystem: boolean;
  assignable: boolean;
  version: number;
  permissions: { key: string; addedBy: number | null }[];
  people: number;
  unknown: string[];
  retiredAt?: string | null;
  retiredBy?: number | null;
  tooPowerful?: string[];
  screens?: ScreenAccess[];
}

export interface CatalogEntry {
  key: string;
  label: string;
  module: string;
  category: string;
  sensitive: string | null;
  ownerControlled: boolean;
  requires: string[];
  routes: string[];
  includes?: string[];
  screens?: ScreenUse[];
}

export interface Catalog {
  version: string;
  policyVersion: string;
  modules: Record<string, string>;
  permissions: CatalogEntry[];
  /** Permissions merged into jobs on Dec 14, with the job each is part of now (for older history entries). */
  retired?: { key: string; label: string; job: string }[];
}

export interface ShadowDiscrepancy {
  person: { id: number; name: string } | null;
  route: string;
  outcome: "oldDenyNewAllow" | "oldAllowNewDeny" | "unmapped" | "error";
  detail: string | null;
  configured: boolean;
  count: number;
  firstAt: string;
  lastAt: string;
  lastStatus: number | null;
  versions: string;
}

export interface ShadowHere {
  on: boolean;
  forcedOff: boolean;
  tablesReady: boolean;
  process: string;
  lastError: string | null;
  pendingEvents: number;
}

export interface ShadowReport {
  status: "off" | "starting" | "healthy" | "problems" | "notReporting" | "tablesMissing";
  period: number;
  ready: boolean;
  shadowMode?: string;
  forcedOff?: boolean;
  onSince?: string | null;
  versions: { catalog: string; policy: string; config?: number };
  retentionDays?: number | null;
  totals?: Record<string, number>;
  matched?: number;
  mismatched?: number;
  overhead?: {
    requests: number;
    averageBeforeAnswerMicros: number;
    averageAfterAnswerMicros: number;
    maxAfterAnswerMicros: number;
    databaseLoads: number;
  };
  processes?: { process: string; lastSeenAt: string; reporting: boolean; evaluated: number; errors: number; flushFailures: number; dropped: number; versions: string }[];
  coverage?: { routes: number; exercised: number; unexercised: { route: string; kind: string; permissions: string[]; why: string[] }[] };
  discrepancies?: ShadowDiscrepancy[];
  live: { routes: number; unmapped: string[]; stale: string[] } | null;
  here: ShadowHere | null;
}

export interface Dates {
  startsAt?: string | null;
  expiresAt?: string | null;
}

export const accessApi = {
  overview: async (): Promise<Overview> => (await axios.get(url("/overview"))).data,
  person: async (id: number): Promise<PersonDetail> => (await axios.get(url(`/people/${id}`))).data,
  assignRole: async (id: number, body: { roleId: number; reason: string } & Dates) => (await axios.post(url(`/people/${id}/roles`), body)).data,
  removeRole: async (id: number, assignmentId: number, reason: string) =>
    (await axios.delete(url(`/people/${id}/roles/${assignmentId}`), { data: { reason } })).data,
  addException: async (id: number, body: { key: string; effect: "allow" | "deny"; reason: string; carriedOver?: boolean } & Dates) =>
    (await axios.post(url(`/people/${id}/exceptions`), body)).data,
  endException: async (id: number, exceptionId: number, reason: string) =>
    (await axios.delete(url(`/people/${id}/exceptions/${exceptionId}`), { data: { reason } })).data,
  decide: async (id: number, items: { key: string; decision: "approve" | "letGo" }[], reason: string) =>
    (await axios.post(url(`/people/${id}/decisions`), { items, reason })).data,
  roles: async (): Promise<{ versions: Versions; roles: RoleDef[] }> => (await axios.get(url("/roles"))).data,
  createRole: async (body: { name: string; description?: string; copyFromRoleId?: number | null; permissions?: string[]; reason: string }) =>
    (await axios.post(url("/roles"), body)).data,
  updateRole: async (id: number, body: { version: number; add?: string[]; remove?: string[]; name?: string; description?: string; reason: string }) =>
    (await axios.put(url(`/roles/${id}`), body)).data,
  catalog: async (): Promise<Catalog> => (await axios.get(url("/catalog"))).data,
  shadow: async (days = 7): Promise<ShadowReport> => (await axios.get(url(`/shadow?days=${days}`))).data,
  setShadow: async (on: boolean, reason: string) => (await axios.put(url("/shadow"), { on, reason })).data,
  // Checkpoint 3
  enforcement: async (): Promise<EnforcementView> => (await axios.get(url("/enforcement"))).data,
  setMode: async (mode: EnforceMode, reason: string) => (await axios.put(url("/enforcement"), { mode, reason })).data,
  switchOn: async (id: number, reason: string) => (await axios.post(url(`/enforcement/people/${id}`), { reason })).data,
  switchOff: async (id: number, reason: string) => (await axios.post(url(`/enforcement/people/${id}/end`), { reason })).data,
  addGrant: async (id: number, roleId: number, reason: string) => (await axios.post(url(`/people/${id}/grants`), { roleId, reason })).data,
  endGrant: async (id: number, grantId: number, reason: string) => (await axios.post(url(`/people/${id}/grants/${grantId}/end`), { reason })).data,
  previewPerson: async (
    id: number,
    body: { addRole?: { roleId: number } & Dates; removeAssignment?: number; addException?: { key: string; effect: "allow" | "deny" } & Dates; endException?: number }
  ): Promise<PersonPreview> => (await axios.post(url(`/people/${id}/preview`), body)).data,
  previewRole: async (id: number, body: { add?: string[]; remove?: string[] }): Promise<RolePreview> => (await axios.post(url(`/roles/${id}/preview`), body)).data,
  retireRole: async (id: number, reason: string) => (await axios.post(url(`/roles/${id}/retire`), { reason })).data,
  restoreRole: async (id: number, reason: string) => (await axios.post(url(`/roles/${id}/restore`), { reason })).data,
  roleHistory: async (id: number): Promise<{ id: number; rows: (SecurityEvent & { actorName: string | null })[] }> => (await axios.get(url(`/roles/${id}/history`))).data,
  history: async (query: { userId?: number; event?: string; from?: string; to?: string; before?: number; limit?: number }): Promise<{ rows: SecurityEvent[]; next: number | null }> =>
    (await axios.get(url("/history"), { params: query })).data,
  verifyHistory: async (): Promise<ChainCheck> => (await axios.get(url("/history/verify"))).data,
};

const usersUrl = (path: string) => `${getServerUrl()}/api/users${path}`;

export const usersAccessApi = {
  summary: async (): Promise<PeopleAccessSummary> => (await axios.get(usersUrl("/access/summary"))).data,
  person: async (id: number): Promise<UserAccess> => (await axios.get(usersUrl(`/${id}/access`))).data,
  preview: async (id: number, body: { addRole?: { roleId: number } & Dates; removeAssignment?: number }): Promise<PersonPreview> =>
    (await axios.post(usersUrl(`/${id}/access/preview`), body)).data,
  giveRole: async (id: number, body: { roleId: number; reason: string } & Dates) => (await axios.post(usersUrl(`/${id}/access/roles`), body)).data,
  endRole: async (id: number, assignmentId: number, reason: string) => (await axios.post(usersUrl(`/${id}/access/roles/${assignmentId}/end`), { reason })).data,
};
