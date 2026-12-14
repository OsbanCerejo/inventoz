import { createContext, useContext, useEffect, useRef, useState, ReactNode } from "react";
import StepUpDialog from "../components/security/StepUpDialog";
import axios from "axios";
import { getServerUrl } from "../config/api";

export interface User {
  id: number;
  name?: string;
  username: string;
  email: string;
  role: "admin" | "listing" | "packing" | "warehouse_l1" | "warehouse_l2" | "accounts";
  isActive: boolean;
}

interface UserPermissions {
  role: string;
  permissions: Record<string, string[]>;
  menu: string[];
  /** True for a person switched over to the new access rules (their screens follow their permissions). */
  newRules?: boolean;
}

/** Set while the password step is done but the second step (security key, app code or backup code) is not. */
export interface MfaPending {
  /** True when the person has nothing set up yet and must set up a key or app before going on. */
  enroll: boolean;
  methods: string[];
}

interface AuthContextType {
  user: User | null;
  token: string | null;
  permissions: UserPermissions | null;
  login: (token: string, user: User, mfa?: (MfaPending & { needed?: boolean }) | null) => Promise<void>;
  logout: () => void;
  mfaPending: MfaPending | null;
  /** Call after the second step succeeded: loads the permissions and lets the person into the app. */
  completeSecondStep: () => Promise<void>;
  /** Asks for a security key or code again (sensitive actions); resolves true when confirmed. */
  requestStepUp: () => Promise<boolean>;
  isAuthenticated: boolean;
  isLoading: boolean;
  hasPermission: (resource: string, action: string) => boolean;
  hasMenuAccess: (menuItem: string) => boolean;
  getPermissionError: (resource: string, action: string) => string | null;
  getMenuAccessError: (menuItem: string) => string | null;
  checkPermissionWithDetails: (resource: string, action: string) => { hasAccess: boolean; error: string | null };
  checkMenuAccessWithDetails: (menuItem: string) => { hasAccess: boolean; error: string | null };
}

const AuthContext = createContext<AuthContextType | undefined>(undefined);

// The access token lives only in this page's memory (checkpoint 1): a script injected into the page can't read it from
// the browser's storage, and it is gone when the tab closes. A reload gets a new one from the refresh cookie, which
// scripts can't read. The browser's storage keeps only who is signed in (so other tabs and a reload know to renew)
// and the time of the last activity (the idle sign-out works across tabs).
const LEGACY_TOKEN_KEY = "token";
const USER_KEY = "user";
const LAST_ACTIVITY_KEY = "lastActivityAt";
const SECOND_STEP_DONE_KEY = "secondStepDoneAt";
const IDLE_TIMEOUT_MINUTES = Number(import.meta.env.VITE_IDLE_TIMEOUT_MINUTES || 30);
const IDLE_TIMEOUT_MS = Math.max(IDLE_TIMEOUT_MINUTES, 1) * 60 * 1000;

const pendingFrom = (mfa: unknown): MfaPending | null => {
  const m = mfa as { needed?: boolean; enroll?: boolean; methods?: string[] } | null | undefined;
  if (!m || !m.needed) return null;
  return { enroll: Boolean(m.enroll), methods: Array.isArray(m.methods) ? m.methods : [] };
};

export const AuthProvider = ({ children }: { children: ReactNode }) => {
  const [user, setUser] = useState<User | null>(null);
  const [token, setToken] = useState<string | null>(null);
  const [permissions, setPermissions] = useState<UserPermissions | null>(null);
  const [isAuthenticated, setIsAuthenticated] = useState(false);
  const [isLoading, setIsLoading] = useState(true);
  const [mfaPending, setMfaPendingState] = useState<MfaPending | null>(null);
  const [stepUpOpen, setStepUpOpen] = useState(false);

  const tokenRef = useRef<string | null>(null);
  const mfaPendingRef = useRef<MfaPending | null>(null);
  const refreshPromiseRef = useRef<Promise<string | null> | null>(null);
  const stepUpRef = useRef<{ promise: Promise<boolean>; resolve: (ok: boolean) => void } | null>(null);
  const idleTimerRef = useRef<number | null>(null);

  const setMfaPending = (value: MfaPending | null) => {
    mfaPendingRef.current = value;
    setMfaPendingState(value);
  };

  const clearIdleTimer = () => {
    if (idleTimerRef.current) {
      window.clearTimeout(idleTimerRef.current);
      idleTimerRef.current = null;
    }
  };

  // Everyone, admins included, is signed out after IDLE_TIMEOUT_MINUTES without mouse or keyboard (Phase 0 security).
  // The server ends the session too, so the token left in this browser stops working.
  const scheduleIdleLogout = (lastActivityAt: number) => {
    clearIdleTimer();
    const elapsed = Date.now() - lastActivityAt;
    const remaining = Math.max(IDLE_TIMEOUT_MS - elapsed, 0);
    idleTimerRef.current = window.setTimeout(() => {
      axios.post(`${getServerUrl()}/auth/logout`, {}, { withCredentials: true }).catch(() => {});
      clearSession();
      window.location.assign("/login");
    }, remaining);
  };

  const getLastActivityAt = () => {
    const raw = Number(localStorage.getItem(LAST_ACTIVITY_KEY) || 0);
    return Number.isFinite(raw) && raw > 0 ? raw : Date.now();
  };

  const touchLastActivity = () => {
    const now = Date.now();
    localStorage.setItem(LAST_ACTIVITY_KEY, String(now));
    scheduleIdleLogout(now);
  };

  const applySession = (newToken: string, newUser: User) => {
    localStorage.removeItem(LEGACY_TOKEN_KEY);
    localStorage.setItem(USER_KEY, JSON.stringify(newUser));
    localStorage.setItem(LAST_ACTIVITY_KEY, String(Date.now()));
    tokenRef.current = newToken;
    setToken(newToken);
    setUser(newUser);
    setIsAuthenticated(true);
    axios.defaults.headers.common["Authorization"] = `Bearer ${newToken}`;
  };

  const clearSession = () => {
    localStorage.removeItem(LEGACY_TOKEN_KEY);
    localStorage.removeItem(USER_KEY);
    localStorage.removeItem(LAST_ACTIVITY_KEY);
    tokenRef.current = null;
    setToken(null);
    setUser(null);
    setPermissions(null);
    setMfaPending(null);
    setIsAuthenticated(false);
    clearIdleTimer();
    delete axios.defaults.headers.common["Authorization"];
    if (stepUpRef.current) {
      stepUpRef.current.resolve(false);
      stepUpRef.current = null;
      setStepUpOpen(false);
    }
  };

  const fetchUserPermissions = async (authToken: string, { keepOnError = false } = {}) => {
    try {
      const controller = new AbortController();
      const timeoutId = window.setTimeout(() => controller.abort(), 5000);
      const response = await axios.get(`${getServerUrl()}/auth/permissions`, {
        headers: { Authorization: `Bearer ${authToken}` },
        signal: controller.signal,
      });
      window.clearTimeout(timeoutId);
      setPermissions(response.data);
      return true;
    } catch (error) {
      console.error("Failed to fetch user permissions:", error);
      if (!keepOnError) setPermissions(null);
      return false;
    }
  };

  // Checkpoint 3: someone's access can change while their screen is open (the owner switches them over to the new
  // rules, or changes one of their roles). The menu reloads it after the server refuses something for lack of access,
  // and when the window gets focus; at most every 15 seconds on focus, every 2 seconds after a refusal. A failed reload
  // keeps the menu as it was (the server decides every request either way).
  const lastReloadRef = useRef(0);
  const reloadPermissions = (afterRefusal: boolean) => {
    const current = tokenRef.current;
    if (!current || mfaPendingRef.current) return;
    const now = Date.now();
    if (now - lastReloadRef.current < (afterRefusal ? 2000 : 15000)) return;
    lastReloadRef.current = now;
    fetchUserPermissions(current, { keepOnError: true });
  };

  // Gets a new access token from the refresh cookie. Also tells whether this session still owes the second step.
  const refreshAccessToken = async () => {
    if (refreshPromiseRef.current) return refreshPromiseRef.current;

    refreshPromiseRef.current = (async () => {
      try {
        const response = await axios.post(
          `${getServerUrl()}/auth/refresh`,
          {},
          { withCredentials: true }
        );
        const { token: refreshedToken, user: refreshedUser, mfa } = response.data || {};
        if (!refreshedToken || !refreshedUser) {
          clearSession();
          return null;
        }
        applySession(refreshedToken, refreshedUser);
        const pending = pendingFrom(mfa);
        setMfaPending(pending);
        if (pending) {
          setPermissions(null);
        } else {
          await fetchUserPermissions(refreshedToken);
        }
        return refreshedToken;
      } catch {
        clearSession();
        return null;
      } finally {
        refreshPromiseRef.current = null;
      }
    })();

    return refreshPromiseRef.current;
  };

  // Opens the "confirm it's you" box; every request that needs it waits for the same answer.
  const requestStepUp = () => {
    if (stepUpRef.current) return stepUpRef.current.promise;
    let resolve: (ok: boolean) => void = () => {};
    const promise = new Promise<boolean>((r) => {
      resolve = r;
    });
    stepUpRef.current = { promise, resolve };
    setStepUpOpen(true);
    return promise;
  };

  const finishStepUp = (ok: boolean) => {
    setStepUpOpen(false);
    const pending = stepUpRef.current;
    stepUpRef.current = null;
    if (pending) pending.resolve(ok);
  };

  useEffect(() => {
    let mounted = true;

    const initializeAuth = async () => {
      // A token saved by the version before checkpoint 1 is removed, never used.
      localStorage.removeItem(LEGACY_TOKEN_KEY);
      // Nobody signed in on this browser: no need to ask the server.
      if (!localStorage.getItem(USER_KEY)) {
        if (mounted) setIsLoading(false);
        return;
      }
      try {
        await refreshAccessToken();
      } finally {
        if (mounted) setIsLoading(false);
      }
    };

    initializeAuth();

    return () => {
      mounted = false;
    };
  }, []);

  useEffect(() => {
    const interceptorId = axios.interceptors.response.use(
      (response) => response,
      async (error) => {
        const status = error?.response?.status;
        const code = error?.response?.data?.code;
        const originalRequest = error?.config || {};
        const url = String(originalRequest?.url || "");

        // The server wants the second step for this session (for example, two-step sign-in was just made required).
        if (status === 403 && code === "mfa_required") {
          setPermissions(null);
          setMfaPending({ enroll: Boolean(error?.response?.data?.enroll), methods: [] });
          return Promise.reject(error);
        }

        // Refused for lack of access (or the check couldn't be made): reload what the menu shows.
        if ((status === 403 && code === "access_denied") || (status === 503 && code === "access_check_failed")) {
          reloadPermissions(true);
          return Promise.reject(error);
        }

        // A sensitive action: confirm with a key or code from the last 10 minutes, then the same request is sent again.
        if (status === 403 && code === "mfa_recent_required" && !originalRequest._stepUp) {
          const confirmed = await requestStepUp();
          if (!confirmed) return Promise.reject(error);
          originalRequest._stepUp = true;
          return axios(originalRequest);
        }

        if (status !== 401) {
          return Promise.reject(error);
        }
        if (originalRequest._retry) {
          clearSession();
          return Promise.reject(error);
        }
        if (url.includes("/auth/login") || url.includes("/auth/refresh")) {
          clearSession();
          return Promise.reject(error);
        }

        originalRequest._retry = true;
        const refreshedToken = await refreshAccessToken();
        if (!refreshedToken) {
          clearSession();
          return Promise.reject(error);
        }

        originalRequest.headers = originalRequest.headers || {};
        originalRequest.headers.Authorization = `Bearer ${refreshedToken}`;
        return axios(originalRequest);
      }
    );

    return () => {
      axios.interceptors.response.eject(interceptorId);
    };
  }, []);

  useEffect(() => {
    if (!isAuthenticated) return undefined;
    const onFocus = () => reloadPermissions(false);
    const onVisible = () => {
      if (document.visibilityState === "visible") reloadPermissions(false);
    };
    window.addEventListener("focus", onFocus);
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      window.removeEventListener("focus", onFocus);
      document.removeEventListener("visibilitychange", onVisible);
    };
    // reloadPermissions reads refs only.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isAuthenticated]);

  useEffect(() => {
    if (!isAuthenticated) return;

    const events: Array<keyof WindowEventMap> = ["mousemove", "keydown", "click", "scroll", "touchstart"];
    const resetIdleTimer = () => touchLastActivity();

    events.forEach((eventName) => window.addEventListener(eventName, resetIdleTimer));
    scheduleIdleLogout(getLastActivityAt());

    return () => {
      events.forEach((eventName) => window.removeEventListener(eventName, resetIdleTimer));
      clearIdleTimer();
    };
  }, [isAuthenticated, user?.role]);

  // Other tabs of this browser: a sign-out there signs out here; the second step done there lets this tab in too.
  useEffect(() => {
    const onStorage = (event: StorageEvent) => {
      if (event.key === LAST_ACTIVITY_KEY && isAuthenticated) {
        scheduleIdleLogout(getLastActivityAt());
        return;
      }
      if ((event.key === USER_KEY || event.key === null) && !localStorage.getItem(USER_KEY)) {
        if (tokenRef.current) clearSession();
        return;
      }
      if (event.key === SECOND_STEP_DONE_KEY && mfaPendingRef.current) {
        refreshAccessToken();
      }
    };
    window.addEventListener("storage", onStorage);
    return () => window.removeEventListener("storage", onStorage);
  }, [isAuthenticated]);

  const login = async (newToken: string, newUser: User, mfa?: (MfaPending & { needed?: boolean }) | null) => {
    setIsLoading(true);
    applySession(newToken, newUser);
    const pending = pendingFrom(mfa);
    setMfaPending(pending);
    if (pending) {
      setPermissions(null);
    } else {
      await fetchUserPermissions(newToken);
    }
    setIsLoading(false);
  };

  const completeSecondStep = async () => {
    const current = tokenRef.current;
    if (!current) return;
    setIsLoading(true);
    setMfaPending(null);
    localStorage.setItem(SECOND_STEP_DONE_KEY, String(Date.now()));
    await fetchUserPermissions(current);
    setIsLoading(false);
  };

  const logout = () => {
    axios
      .post(`${getServerUrl()}/auth/logout`, {}, { withCredentials: true })
      .catch(() => {});
    clearSession();
    setIsLoading(false);
  };

  const hasPermission = (resource: string, action: string): boolean => {
    if (!permissions) {
      console.warn(`Permission check failed: permissions not loaded for resource '${resource}', action '${action}'`);
      return false;
    }

    const resourcePermissions = permissions.permissions[resource];
    if (!resourcePermissions) {
      console.warn(`No permissions found for resource '${resource}' in role '${permissions.role}'`);
      return false;
    }

    const hasAccess = resourcePermissions.includes(action);
    if (!hasAccess) {
      console.warn(`Action '${action}' not allowed for resource '${resource}' in role '${permissions.role}'`);
    }

    return hasAccess;
  };

  const hasMenuAccess = (menuItem: string): boolean => {
    if (!permissions) {
      console.warn(`Menu access check failed: permissions not loaded for menu item '${menuItem}'`);
      return false;
    }

    const hasAccess = permissions.menu.includes(menuItem);
    if (!hasAccess) {
      console.warn(`Menu item '${menuItem}' not accessible for role '${permissions.role}'`);
    }

    return hasAccess;
  };

  const getPermissionError = (resource: string, action: string): string | null => {
    if (!permissions) {
      return "Permissions not loaded";
    }

    const resourcePermissions = permissions.permissions[resource];
    if (!resourcePermissions) {
      return `No permissions found for resource '${resource}' in role '${permissions.role}'`;
    }

    const hasAccess = resourcePermissions.includes(action);
    if (!hasAccess) {
      return `Action '${action}' not allowed for resource '${resource}' in role '${permissions.role}'`;
    }

    return null;
  };

  const getMenuAccessError = (menuItem: string): string | null => {
    if (!permissions) {
      return "Permissions not loaded";
    }

    const hasAccess = permissions.menu.includes(menuItem);
    if (!hasAccess) {
      return `Menu item '${menuItem}' not accessible for role '${permissions.role}'`;
    }

    return null;
  };

  const checkPermissionWithDetails = (
    resource: string,
    action: string
  ): { hasAccess: boolean; error: string | null } => {
    if (!permissions) {
      return { hasAccess: false, error: "Permissions not loaded" };
    }

    const resourcePermissions = permissions.permissions[resource];
    if (!resourcePermissions) {
      return { hasAccess: false, error: `No permissions found for resource '${resource}' in role '${permissions.role}'` };
    }

    const hasAccess = resourcePermissions.includes(action);
    if (!hasAccess) {
      return { hasAccess: false, error: `Action '${action}' not allowed for resource '${resource}' in role '${permissions.role}'` };
    }

    return { hasAccess: true, error: null };
  };

  const checkMenuAccessWithDetails = (menuItem: string): { hasAccess: boolean; error: string | null } => {
    if (!permissions) {
      return { hasAccess: false, error: "Permissions not loaded" };
    }

    const hasAccess = permissions.menu.includes(menuItem);
    if (!hasAccess) {
      return { hasAccess: false, error: `Menu item '${menuItem}' not accessible for role '${permissions.role}'` };
    }

    return { hasAccess: true, error: null };
  };

  return (
    <AuthContext.Provider
      value={{
        user,
        token,
        permissions,
        login,
        logout,
        mfaPending,
        completeSecondStep,
        requestStepUp,
        isAuthenticated,
        isLoading,
        hasPermission,
        hasMenuAccess,
        getPermissionError,
        getMenuAccessError,
        checkPermissionWithDetails,
        checkMenuAccessWithDetails,
      }}
    >
      {children}
      <StepUpDialog open={stepUpOpen} onClose={finishStepUp} />
    </AuthContext.Provider>
  );
};

export const useAuth = () => {
  const context = useContext(AuthContext);
  if (context === undefined) {
    throw new Error("useAuth must be used within an AuthProvider");
  }
  return context;
};
