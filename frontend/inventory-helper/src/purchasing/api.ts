// Calls to /api/purchasing. Uses the app's axios, which already carries the signed-in user's token.
import axios from "axios";
import { getApiUrl } from "../config/api";

export const AREAS = ["overview", "invoices", "receiving", "payments", "vendors", "reports", "settings", "corrections"] as const;
export type Area = (typeof AREAS)[number];

/** Switches for one sensitive function inside an area (vendor_banking: bank details on vendor profiles). */
export type Capability = "vendor_banking";

export interface Features {
  enabled: boolean;
  areas: Record<Area, { read: boolean; write: boolean }>;
  capabilities?: Partial<Record<Capability, { read: boolean; write: boolean }>>;
  environment: { enabled: boolean; writes: boolean };
  /** Which code path records each kind of money write ("service" once moved to Purchasing). Sent only when enabled. */
  writeAuthority?: Record<string, string>;
  /** Release 5.1: whether old data (entered before `before`) is hidden everywhere in Purchasing. */
  oldData?: { hidden: boolean; before: string };
}

export type FeaturesResult =
  | { state: "ready"; features: Features }
  | { state: "updating" } // 503: migrations pending on the server
  | { state: "error"; message: string };

/** What the menu may show. Display only: the server checks every request again. */
export const loadFeatures = async (): Promise<FeaturesResult> => {
  try {
    const res = await axios.get<Features>(getApiUrl("/api/purchasing/features"));
    return { state: "ready", features: res.data };
  } catch (error) {
    if (axios.isAxiosError(error) && error.response?.status === 503) return { state: "updating" };
    if (axios.isAxiosError(error) && error.response?.status === 404) {
      // An older backend without Purchasing at all.
      return { state: "ready", features: { enabled: false, areas: {} as Features["areas"], environment: { enabled: false, writes: false } } };
    }
    return { state: "error", message: "Purchasing could not be loaded. Check your connection and reload." };
  }
};
