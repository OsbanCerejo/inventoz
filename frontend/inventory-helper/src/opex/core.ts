// Shared state and colours for the Operating Expenses screens (no components here, so React fast refresh works).
import { createContext, useCallback, useContext, useEffect, useRef, useState } from "react";
import type { Tone } from "./logic";
import { toApiError, type ApiError, type Category, type Me } from "./api";

export const C = {
  bg: "#f4f6f9",
  card: "#ffffff",
  ink: "#16202c",
  muted: "#5f6b7a",
  faint: "#8a94a3",
  line: "#e4e8ee",
  accent: "#2f5bd3",
  accentSoft: "#e8eefc",
  bar: "#3b6fe0",
  barSoft: "#c9d7f7",
};
export const TONES: Record<Tone, { fg: string; bg: string; bar: string }> = {
  neutral: { fg: "#4a5563", bg: "#eef1f5", bar: "#9aa5b4" },
  info: { fg: "#2448b0", bg: "#e8eefc", bar: "#3b6fe0" },
  ok: { fg: "#11714a", bg: "#e1f4ea", bar: "#1f9d6a" },
  warn: { fg: "#8a5200", bg: "#fdf1d9", bar: "#d98e04" },
  bad: { fg: "#b3261e", bg: "#fde8e5", bar: "#d93b30" },
};

export interface OpexCtx {
  me: Me;
  categories: Category[];
  categoryName: (id: number | null | undefined) => string;
  reloadCategories: () => void;
  /** Bumped after every saved change, so open pages load again. */
  version: number;
  changed: () => void;
  openAdd: (prefill?: Partial<import("./logic").ExpenseForm> & { fromTemplate?: import("./logic").Template }) => void;
  openExpense: (id: number) => void;
}
export const OpexContext = createContext<OpexCtx | null>(null);
export const useOpex = (): OpexCtx => {
  const c = useContext(OpexContext);
  if (!c) throw new Error("useOpex outside OpexContext");
  return c;
};

/** Loads data and reloads when `deps` (or the section's change counter) change; keeps the last data while reloading. */
export const useLoad = <T,>(load: () => Promise<T>, deps: unknown[]): { data: T | null; error: ApiError | null; loading: boolean; reload: () => void } => {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<ApiError | null>(null);
  const [loading, setLoading] = useState(true);
  const [tick, setTick] = useState(0);
  const seq = useRef(0);
  useEffect(() => {
    const mine = (seq.current += 1);
    setLoading(true);
    load()
      .then((d) => {
        if (mine !== seq.current) return;
        setData(d);
        setError(null);
      })
      .catch((e) => {
        if (mine !== seq.current) return;
        setError(toApiError(e));
      })
      .finally(() => {
        if (mine === seq.current) setLoading(false);
      });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [...deps, tick]);
  const reload = useCallback(() => setTick((t) => t + 1), []);
  return { data, error, loading, reload };
};

