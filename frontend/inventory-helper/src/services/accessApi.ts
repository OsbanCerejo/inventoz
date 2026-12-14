// The owner's Access review (backend core/access/router.js, mounted at /api/access). Owner only. Everything saved here
// is a draft: today's access settings on the Users page keep deciding every request until checkpoint 3. Changes need a
// recent confirmation for an owner who uses two-step sign-in; AuthContext's axios handler asks for it and retries.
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
}

export interface Overview {
  versions: Versions;
  draft: true;
  shadowMode: string;
  people: PersonSummary[];
  totals: { people: number; active: number; configured: number; complete: number; pending: number; outdated: number };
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

export interface PersonDetail {
  versions: Versions;
  person: PersonSummary;
  rows: Row[];
  assignments: Assignment[];
  exceptions: AccessException[];
  decisions: Decision[];
  history: HistoryEntry[];
  roles: { id: number; name: string; assignable: boolean; version: number }[];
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
}

export interface Catalog {
  version: string;
  policyVersion: string;
  modules: Record<string, string>;
  permissions: CatalogEntry[];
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
};
