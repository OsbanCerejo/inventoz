// Vendor lookup lists (categories, contact roles, ...), loaded once per visit and shared by every vendor screen.
import { useEffect, useState } from "react";
import { vendorApi } from "./vendorApi";
import type { Lookups } from "./types";

let cached: Promise<Lookups> | null = null;

const load = (): Promise<Lookups> => {
  if (!cached) {
    cached = vendorApi.lookups().catch((error) => {
      cached = null; // try again next time
      throw error;
    });
  }
  return cached;
};

const EMPTY: Lookups = { categories: [], contactRoles: [], addressTypes: [], paymentMethods: [], agreementKinds: [], termTypes: [], termBases: [] };

/** The lists, or empty lists until they arrive (screens still work; labels fall back to codes). */
export const useLookups = (): Lookups => {
  const [value, setValue] = useState<Lookups>(EMPTY);
  useEffect(() => {
    let alive = true;
    load().then(
      (l) => {
        if (alive) setValue(l);
      },
      () => undefined
    );
    return () => {
      alive = false;
    };
  }, []);
  return value;
};

export const labelOf = (list: Array<{ code: string; label: string }>, code: string | null | undefined): string =>
  (code && list.find((x) => x.code === code)?.label) || code || "";
