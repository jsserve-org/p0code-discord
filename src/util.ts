/** An error whose message is safe to show in Discord, in Settings and in the terminal. */
export class UserError extends Error {}

/** Anything else could carry a URL with a token or a private path, so its text is dropped. */
export const safeMessage = (error: unknown): string =>
  error instanceof UserError ? error.message : "Something went wrong.";

export type Json = Record<string, unknown>;

export const isObject = (value: unknown): value is Json =>
  typeof value === "object" && value !== null && !Array.isArray(value);

export const parseJson = (text: string): unknown => {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
};

export type Fetch = (url: string, init?: RequestInit) => Promise<Response>;
