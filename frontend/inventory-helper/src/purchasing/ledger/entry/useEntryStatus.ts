// Whether invoices are added and edited in Purchasing yet (Release 4's opening step), and what this person may do.
// For showing buttons only: the server refuses every write until the opening, and checks each permission again.
import { useCallback } from "react";
import { usePurchasingAccess } from "../../context";
import { useLoad } from "../../shared/useLoad";
import { entryApi, type EntryStatus } from "./entryApi";

export interface EntryAccess {
  open: boolean;
  canCreate: boolean;
  canEdit: boolean;
  canArchive: boolean;
  reload: () => void;
}

const CLOSED: EntryStatus = { open: false, canCreate: false, canEdit: false, canArchive: false };

export function useEntryStatus(): EntryAccess {
  const access = usePurchasingAccess();
  const readable = access.read("invoices");
  const loader = useCallback(() => entryApi.status(), []);
  // An older server (no such route) or a refusal reads as "not open": the old screens stay as they were.
  const status = useLoad(readable ? loader : null);
  const s = status.data ?? CLOSED;
  const writable = s.open && access.write("invoices");
  return {
    open: s.open,
    canCreate: writable && s.canCreate,
    canEdit: writable && s.canEdit,
    canArchive: writable && s.canArchive,
    reload: status.reload,
  };
}
