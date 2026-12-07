// Write authority on screens: whether money writes are already recorded in Purchasing or still in the Invoice
// Tracker. Admins can read it from the settings route; for everyone else it is learned from the server's first
// refusal (409 not_moved_to_purchasing) and remembered while the section is open. Display only: the server
// refuses every money write until the cutover, whatever the screen shows.
import { createContext, useContext } from "react";
import type { ApiError } from "../http";

export type WriteType = "payments.record" | "credits.refunds_holds";
export type Owner = "service" | "legacy" | "unknown";

export interface AuthorityState {
  owner: (writeType: WriteType) => Owner;
  /** Call with a write's error: a not_moved_to_purchasing refusal marks the write type as still in the Invoice Tracker. */
  learn: (writeType: WriteType, error: ApiError) => void;
}

export const AuthorityContext = createContext<AuthorityState>({ owner: () => "unknown", learn: () => undefined });
export const useAuthority = (): AuthorityState => useContext(AuthorityContext);

export const NOT_MOVED: Record<WriteType, { title: string; body: string }> = {
  "payments.record": {
    title: "Payments are still recorded in the Invoice Tracker",
    body: "Balances and history show here. Record payments in the Invoice Tracker until Purchasing takes over; nothing is saved from this page.",
  },
  "credits.refunds_holds": {
    // The Invoice Tracker never recorded them: they are locked until the opening step (Release 3).
    title: "Credits, refunds and holds aren't open in Purchasing yet",
    body: "They open here once the owner switches them on. Nothing is saved from this page.",
  },
};

export const isNotMoved = (error: ApiError | null | undefined): boolean => error?.code === "not_moved_to_purchasing";

/** The write type a transaction's follow-up actions fall under. */
export const writeTypeOf = (t: { type: string }): WriteType => (t.type === "credit_memo" || t.type === "refund" ? "credits.refunds_holds" : "payments.record");
