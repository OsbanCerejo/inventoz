// The Purchasing section's shared state: what the server said this user may see (features) and the user's
// permissions, for showing or hiding buttons. Provided by PurchasingSection.
import { createContext, useContext } from "react";
import type { Access } from "./access";

export const PurchasingContext = createContext<Access | null>(null);

export const usePurchasingAccess = (): Access => {
  const value = useContext(PurchasingContext);
  if (!value) throw new Error("usePurchasingAccess must be used inside the Purchasing section");
  return value;
};
