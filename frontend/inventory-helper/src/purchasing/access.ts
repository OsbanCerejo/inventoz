// What this user may see and do in Purchasing, for showing or hiding menus and buttons only. The server checks
// the feature flag and the permission again on every request; a hidden button is never the protection.
import type { Area, Capability, Features } from "./api";

export interface PermissionsShape {
  role: string;
  permissions: Record<string, string[]>;
  menu: string[];
}

/** True when the signed-in user holds `resource.action` (admins hold every catalog permission). Never logs. */
export const allows = (p: PermissionsShape | null | undefined, resource: string, action: string): boolean =>
  Boolean(p && (p.role === "admin" || p.permissions?.[resource]?.includes(action)));

/** The permission each area's pages need to show anything (the routes behind them check the same one). */
export const AREA_VIEW_PERMISSION: Partial<Record<Area, [string, string]>> = {
  overview: ["payments", "view"],
  invoices: ["payments", "view"],
  receiving: ["receiving", "receive"],
  payments: ["payments", "view"],
  reports: ["payments", "view"],
  vendors: ["vendors", "view"],
  settings: ["purchasingSettings", "manage"],
};

export const areaReadable = (features: Features | null | undefined, perms: PermissionsShape | null | undefined, area: Area): boolean => {
  if (!features?.enabled || !features.areas?.[area]?.read) return false;
  const need = AREA_VIEW_PERMISSION[area];
  return need ? allows(perms, need[0], need[1]) : true;
};

export interface Access {
  userId: number | null;
  /** The area is enabled for this user at all (read). */
  read: (area: Area) => boolean;
  /** The area is enabled for changes (write mode). */
  write: (area: Area) => boolean;
  capability: (name: Capability, need?: "read" | "write") => boolean;
  can: (resource: string, action: string) => boolean;
  /** Release 5.1: whether old data is hidden (from the features answer; each scoped answer says it again). */
  oldData?: { hidden: boolean; before: string } | null;
}

export const buildAccess = (features: Features, perms: PermissionsShape | null | undefined, userId: number | null): Access => ({
  userId,
  read: (area) => areaReadable(features, perms, area),
  write: (area) => areaReadable(features, perms, area) && Boolean(features.areas?.[area]?.write),
  capability: (name, need = "read") => Boolean(features.capabilities?.[name]?.[need]),
  can: (resource, action) => allows(perms, resource, action),
  oldData: features.oldData ?? null,
});
