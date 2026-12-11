// The main menu's "Expenses" link: shown only when /api/opex/me answers (the user has access and the owner is set
// up). Checked after sign-in and when the window regains focus; any failure hides it. Display only: the server checks
// every request.
import { useEffect, useState } from "react";
import axios from "axios";
import { getApiUrl } from "../config/api";

export const currentMonthOf = (today: string): string => today.slice(0, 7);

export const useOpexMenu = (isAuthenticated: boolean): boolean => {
  const [visible, setVisible] = useState(false);
  useEffect(() => {
    if (!isAuthenticated) {
      setVisible(false);
      return undefined;
    }
    let alive = true;
    let inFlight = false;
    const check = async () => {
      if (inFlight) return;
      inFlight = true;
      try {
        await axios.get(getApiUrl("/api/opex/me"));
        if (alive) setVisible(true);
      } catch {
        if (alive) setVisible(false);
      } finally {
        inFlight = false;
      }
    };
    check();
    window.addEventListener("focus", check);
    return () => {
      alive = false;
      window.removeEventListener("focus", check);
    };
  }, [isAuthenticated]);
  return visible;
};
