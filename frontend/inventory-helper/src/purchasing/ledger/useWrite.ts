// One money form's submit state: a request id made when the form opens (reused if the same form is sent again),
// busy and error states, and whether the write type is still in the Invoice Tracker (then the form is read-only).
import { useState } from "react";
import { newRequestKey, toApiError, type ApiError } from "../http";
import { useOpenReset } from "../shared/useOpenReset";
import { useAuthority, type WriteType } from "./authority";

export interface WriteForm {
  busy: boolean;
  error: ApiError | null;
  setError: (error: ApiError | null) => void;
  /** True when the server said this kind of write is still done in the Invoice Tracker. */
  locked: boolean;
  /** Runs the request with this form's request id; resolves true on success. */
  run: (send: (requestKey: string) => Promise<unknown>) => Promise<boolean>;
}

export function useWrite(open: boolean, writeType: WriteType | null): WriteForm {
  const authority = useAuthority();
  const [key, setKey] = useState(() => newRequestKey("ui"));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<ApiError | null>(null);
  useOpenReset(open, () => {
    setKey(newRequestKey("ui"));
    setBusy(false);
    setError(null);
  });
  const locked = writeType !== null && authority.owner(writeType) === "legacy";
  const run = async (send: (requestKey: string) => Promise<unknown>): Promise<boolean> => {
    setBusy(true);
    setError(null);
    try {
      await send(key);
      return true;
    } catch (e) {
      const err = toApiError(e, { write: true });
      if (writeType) authority.learn(writeType, err);
      setError(err);
      return false;
    } finally {
      setBusy(false);
    }
  };
  return { busy, error, setError, locked, run };
}
