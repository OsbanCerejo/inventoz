// The main navigation's Purchasing entry (Vendors is a tab inside it; its own menu link was removed on Dec 10, 2026).
// Shown only when /api/purchasing/features says an area is readable for this user (and the user holds the permission
// its pages need). Checked after sign-in and whenever the window regains focus or an admin changes a setting; any
// failure hides it. Display only: the server checks every request.
import { useEffect, useState } from "react";
import { AREAS, loadFeatures, type Features } from "./api";
import { areaReadable, type PermissionsShape } from "./access";

export interface PurchasingMenu {
  purchasing: boolean;
}

const HIDDEN: PurchasingMenu = { purchasing: false };

/** Sent on window when an admin changes who sees an area, so the menu checks again at once. */
export const FEATURES_CHANGED = "purchasing:features-changed";

export const purchasingMenuFor = (features: Features | null, perms: PermissionsShape | null | undefined): PurchasingMenu => {
  if (!features) return HIDDEN;
  return { purchasing: AREAS.some((a) => areaReadable(features, perms, a)) };
};

export const usePurchasingMenu = (isAuthenticated: boolean, perms: PermissionsShape | null | undefined): PurchasingMenu => {
  const [features, setFeatures] = useState<Features | null>(null);

  useEffect(() => {
    if (!isAuthenticated) {
      setFeatures(null);
      return undefined;
    }
    let alive = true;
    let inFlight = false;
    let again = false; // a request that came in while one was running: check once more after it
    const check = async () => {
      if (inFlight) {
        again = true;
        return;
      }
      inFlight = true;
      do {
        again = false;
        const result = await loadFeatures();
        if (alive) setFeatures(result.state === "ready" ? result.features : null);
      } while (again && alive);
      inFlight = false;
    };
    check();
    const onFocus = () => {
      check();
    };
    window.addEventListener("focus", onFocus);
    window.addEventListener(FEATURES_CHANGED, onFocus);
    return () => {
      alive = false;
      window.removeEventListener("focus", onFocus);
      window.removeEventListener(FEATURES_CHANGED, onFocus);
    };
  }, [isAuthenticated]);

  return purchasingMenuFor(features, perms);
};
