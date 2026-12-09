import axios from "axios";

/** The server's error message, or the fallback. */
export const apiError = (error: unknown, fallback: string): string =>
  (axios.isAxiosError(error) && (error.response?.data as { error?: string } | undefined)?.error) || fallback;
