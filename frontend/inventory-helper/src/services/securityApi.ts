// Two-step sign-in calls (backend routes/mfa.js, mounted at /auth/mfa). The access token goes with every call through
// axios's default header, which AuthContext sets. Security keys and passkeys use @simplewebauthn/browser, which talks
// to the browser's own WebAuthn: no cryptography here.
import axios from "axios";
import { startAuthentication, startRegistration } from "@simplewebauthn/browser";
import { getServerUrl } from "../config/api";

const url = (path: string) => `${getServerUrl()}/auth/mfa${path}`;

export interface Factor {
  id: number;
  type: "webauthn" | "totp";
  name: string;
  createdAt: string;
  lastUsedAt: string | null;
}

export interface SecurityStatus {
  enabled: boolean;
  required: boolean;
  enforced: boolean;
  isOwner: boolean;
  sessionConfirmed: boolean;
  recentlyConfirmed: boolean;
  factors: Factor[];
  backupCodesLeft: number;
  totpAvailable: boolean;
}

export interface SecurityEvent {
  seq: number;
  at: string;
  byThisPerson: boolean;
  event: string;
  details: Record<string, unknown> | null;
  ip: string | null;
}

export interface AddedFactor {
  factorId: number;
  firstFactor: boolean;
  backupCodes: string[] | null;
}

/** The server's message for a failed call, or a plain fallback. */
export const errorText = (error: unknown, fallback = "Something went wrong. Please try again."): string => {
  const e = error as { name?: string; message?: string; response?: { data?: { error?: string } } };
  if (e?.response?.data?.error) return e.response.data.error;
  // The browser's own answers when the key prompt is closed, times out, or the key is already on this account.
  if (e?.name === "NotAllowedError") return "The security key request was cancelled or timed out. Try again.";
  if (e?.name === "InvalidStateError") return "This security key is already on your account.";
  if (e?.name === "SecurityError") return "Security keys don't work on this address. Use the Inventoz address you normally use.";
  return fallback;
};

export const webauthnSupported = () => typeof window !== "undefined" && Boolean(window.PublicKeyCredential);

export const securityApi = {
  status: async (): Promise<SecurityStatus> => (await axios.get(url("/status"))).data,
  history: async (): Promise<SecurityEvent[]> => (await axios.get(url("/history"))).data.events,

  /** Asks the browser for the security key (touch / PIN / fingerprint) and checks the answer on the server. */
  confirmWithKey: async () => {
    const options = (await axios.post(url("/webauthn/authenticate/options"))).data;
    const response = await startAuthentication({ optionsJSON: options });
    return (await axios.post(url("/webauthn/authenticate/verify"), { response })).data;
  },
  confirmWithAppCode: async (code: string) => (await axios.post(url("/totp/verify"), { code })).data,
  confirmWithBackupCode: async (code: string) => (await axios.post(url("/backup/verify"), { code })).data,

  addKey: async (name: string): Promise<AddedFactor> => {
    const options = (await axios.post(url("/webauthn/register/options"))).data;
    const response = await startRegistration({ optionsJSON: options });
    return (await axios.post(url("/webauthn/register/verify"), { response, name })).data;
  },
  startApp: async (): Promise<{ secret: string; uri: string }> => (await axios.post(url("/totp/setup"))).data,
  finishApp: async (code: string, name: string): Promise<AddedFactor> => (await axios.post(url("/totp/confirm"), { code, name })).data,

  removeFactor: async (id: number): Promise<{ removed: boolean; turnedOff: boolean }> => (await axios.delete(url(`/factors/${id}`))).data,
  newBackupCodes: async (): Promise<{ backupCodes: string[] }> => (await axios.post(url("/backup/regenerate"))).data,

  signOutEverywhere: async () => (await axios.post(`${getServerUrl()}/auth/logout-all`, {}, { withCredentials: true })).data,
};
