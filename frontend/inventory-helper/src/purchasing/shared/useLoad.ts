// Loads data for a screen with explicit loading and error states. The loader must be memoised (useCallback):
// it runs again whenever it changes, or when reload() is called. Data already shown stays visible while a reload
// runs, so the screen doesn't flash.
import { useCallback, useEffect, useState } from "react";
import { toApiError, type ApiError } from "../http";

export interface Loaded<T> {
  data: T | null;
  error: ApiError | null;
  loading: boolean;
  reload: () => void;
  /** Replaces the data with a value the server just returned (after a save). */
  setData: (data: T) => void;
}

export function useLoad<T>(loader: (() => Promise<T>) | null): Loaded<T> {
  const [state, setState] = useState<{ data: T | null; error: ApiError | null; loading: boolean }>({
    data: null,
    error: null,
    loading: Boolean(loader),
  });
  const [tick, setTick] = useState(0);

  useEffect(() => {
    if (!loader) {
      setState({ data: null, error: null, loading: false });
      return undefined;
    }
    let alive = true;
    setState((s) => ({ ...s, loading: true, error: null }));
    loader().then(
      (data) => {
        if (alive) setState({ data, error: null, loading: false });
      },
      (error) => {
        if (alive) setState((s) => ({ data: s.data, error: toApiError(error), loading: false }));
      }
    );
    return () => {
      alive = false;
    };
  }, [loader, tick]);

  const reload = useCallback(() => setTick((t) => t + 1), []);
  const setData = useCallback((data: T) => setState({ data, error: null, loading: false }), []);
  return { ...state, reload, setData };
}
