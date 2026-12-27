import { isObject, UserError } from "./util.ts";

export interface Config {
  readonly guildId: string;
  readonly userIds: ReadonlyArray<string>;
  /** Every thread in these projects is visible. */
  readonly projectIds: ReadonlyArray<string>;
  /** Threads visible on their own, whatever their project. */
  readonly threadIds: ReadonlyArray<string>;
}

const KEYS = ["guildId", "userIds", "projectIds", "threadIds"];
const MAX_ENTRIES = 25;

const isSnowflake = (value: unknown): value is string =>
  typeof value === "string" && /^\d{17,20}$/.test(value);
const isEntityId = (value: unknown): value is string =>
  typeof value === "string" && /^[^\s*]{1,512}$/.test(value);

/** Refuses anything unclear instead of guessing: this is the allowlist. */
export const parseConfig = (raw: unknown): Config => {
  if (!isObject(raw)) throw new UserError("The configuration must be a JSON object.");
  const unknown = Object.keys(raw).find((key) => !KEYS.includes(key));
  if (unknown !== undefined) {
    throw new UserError(`Unknown setting. Use only ${KEYS.join(", ")}.`);
  }
  const list = (key: string, valid: (value: unknown) => value is string) => {
    const value = raw[key] ?? [];
    if (!Array.isArray(value) || value.length > MAX_ENTRIES || !value.every(valid)) {
      throw new UserError(`${key} must be a list of at most ${MAX_ENTRIES} ids, as strings.`);
    }
    return [...new Set(value)];
  };
  if (!isSnowflake(raw.guildId)) {
    throw new UserError("guildId must be a Discord server ID, as a string.");
  }
  const config: Config = {
    guildId: raw.guildId,
    userIds: list("userIds", isSnowflake),
    projectIds: list("projectIds", isEntityId),
    threadIds: list("threadIds", isEntityId),
  };
  if (config.userIds.length === 0) throw new UserError("Allow at least one Discord user ID.");
  if (config.projectIds.length + config.threadIds.length === 0) {
    throw new UserError("Allow at least one project or thread ID.");
  }
  return config;
};

export const isAllowedThread = (
  config: Config,
  thread: { readonly threadId: string; readonly projectId: string },
) => config.projectIds.includes(thread.projectId) || config.threadIds.includes(thread.threadId);
