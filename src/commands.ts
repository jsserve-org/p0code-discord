/** The /p0 command: who may use it, what it shows, and the confirmation before every change. */
import * as crypto from "node:crypto";

import { type Config, isAllowedThread } from "./config.ts";
import type { DiscordApi, Interaction } from "./discord.ts";
import type { P0code, SendMode, Thread } from "./p0code.ts";
import { isObject, type Json, safeMessage, UserError } from "./util.ts";

const InteractionType = { command: 2, component: 3, autocomplete: 4 } as const;
const ResponseType = { message: 4, deferredMessage: 5, updateMessage: 7, choices: 8 } as const;
const OptionType = { subcommand: 1, string: 3 } as const;
const EPHEMERAL = 64;

const MAX_MESSAGE = 1_500;
const MAX_LISTED = 15;
const CONFIRM_MS = 2 * 60_000;
/** Autocomplete asks on every key press. */
const SUGGESTIONS_MS = 10_000;

/** Full access is left out on purpose, and so is any mode this plugin does not know. */
const WRITABLE_MODES: Record<string, string> = {
  "approval-required": "Supervised",
  "auto-accept-edits": "Auto-accept edits",
  auto: "Auto",
};
const modeLabel = (mode: string) =>
  WRITABLE_MODES[mode] ?? (mode === "full-access" ? "Full access" : mode);

const threadOption = {
  type: OptionType.string,
  name: "thread",
  description: "The thread",
  required: true,
  autocomplete: true,
};

export const COMMANDS: ReadonlyArray<Json> = [
  {
    name: "p0",
    description: "Manage allowed p0code threads",
    // Hidden from everyone but server administrators until they allow others in Integrations.
    default_member_permissions: "0",
    contexts: [0],
    integration_types: [0],
    options: [
      { type: OptionType.subcommand, name: "list", description: "List active threads" },
      {
        type: OptionType.subcommand,
        name: "status",
        description: "Show one thread's status",
        options: [threadOption],
      },
      {
        type: OptionType.subcommand,
        name: "send",
        description: "Send a follow-up message, after you confirm",
        options: [
          threadOption,
          {
            type: OptionType.string,
            name: "message",
            description: "What to tell the agent",
            required: true,
            max_length: MAX_MESSAGE,
          },
          {
            type: OptionType.string,
            name: "when",
            description: "Default: as the next turn",
            choices: [
              { name: "As the next turn", value: "queue" },
              { name: "Now, into the running turn", value: "steer" },
            ],
          },
        ],
      },
      {
        type: OptionType.subcommand,
        name: "stop",
        description: "Stop a thread's work, after you confirm",
        options: [threadOption],
      },
      {
        type: OptionType.subcommand,
        name: "settle",
        description: "Settle an idle thread, after you confirm",
        options: [threadOption],
      },
    ],
  },
];

type Change =
  | { readonly kind: "send"; readonly message: string; readonly mode: SendMode }
  | { readonly kind: "stop" }
  | { readonly kind: "settle" };

interface Pending {
  readonly id: string;
  readonly change: Change;
  readonly thread: Thread;
  readonly channelId: string | null;
  readonly expiresAt: number;
}

/** Titles come from agents and web pages, so they must not format, link or mention. */
const plain = (text: string, max: number) => {
  const clean = text.replace(/[\p{Cc}\p{Cf}\s]+/gu, " ").trim();
  const short = clean.length > max ? `${clean.slice(0, max - 1).toWellFormed()}…` : clean;
  return short || "Untitled";
};
const escaped = (text: string) => text.replace(/[\\*_~`|<>#[\]():@-]/g, "\\$&");
const titleOf = (thread: Thread) => `**${escaped(plain(thread.title, 80))}**`;

const statusOf = (thread: Thread) =>
  thread.waiting ? "needs your input in p0code" : thread.status.replaceAll("_", " ");
const updated = (thread: Thread) => {
  const time = Date.parse(thread.updatedAt);
  return Number.isNaN(time) ? "" : ` · <t:${Math.floor(time / 1000)}:R>`;
};

const reply = (content: string, more: Json = {}): Json => ({
  content,
  embeds: [],
  components: [],
  allowed_mentions: { parse: [] },
  ...more,
});

const preview = (change: Change, thread: Thread) => {
  const about = `${titleOf(thread)} (${escaped(modeLabel(thread.runtimeMode))}, ${escaped(statusOf(thread))})`;
  switch (change.kind) {
    case "send":
      return `Send this ${change.mode === "steer" ? "into the running turn" : "as the next turn"} of ${about}?`;
    case "stop":
      return `Stop ${about}? This ends its running turn and the tasks it delegated.`;
    case "settle":
      return `Settle ${about}? It leaves the active list.`;
  }
};

export const makeCommands = (options: {
  readonly config: Config;
  readonly applicationId: string;
  readonly canWrite: boolean;
  readonly discord: DiscordApi;
  readonly p0code: P0code;
  /** Records a change someone confirmed: ids only, never the message. */
  readonly audit: (entry: string) => void;
}) => {
  const { config, discord, p0code } = options;
  /** One per user, so an old confirmation dies when a new one is asked. */
  const pending = new Map<string, Pending>();
  let suggestions: { readonly at: number; readonly threads: Promise<ReadonlyArray<Thread>> } | null =
    null;

  const activeThreads = async (): Promise<ReadonlyArray<Thread>> => {
    const found = await Promise.all([
      ...config.projectIds.map((id) => p0code.listProject(id)),
      ...config.threadIds.map(async (id) => {
        const thread = await p0code.readThread(id);
        return thread === null ? [] : [thread];
      }),
    ]);
    const threads = new Map(found.flat().map((thread) => [thread.threadId, thread]));
    return [...threads.values()]
      .filter((thread) => isAllowedThread(config, thread) && !thread.settled && !thread.archived)
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  };

  /** A thread outside the allowlist and one that does not exist look the same. */
  const allowedThread = async (threadId: string): Promise<Thread> => {
    const thread = await p0code.readThread(threadId);
    if (thread === null || !isAllowedThread(config, thread)) {
      throw new UserError("That is not a thread Discord may use.");
    }
    return thread;
  };

  const writableThread = async (threadId: string): Promise<Thread> => {
    if (!options.canWrite) {
      throw new UserError("Discord has read-only access to p0code, so it cannot change threads.");
    }
    const thread = await allowedThread(threadId);
    if (!Object.hasOwn(WRITABLE_MODES, thread.runtimeMode)) {
      throw new UserError(
        `This thread runs in ${modeLabel(thread.runtimeMode)}. Discord cannot act on it; use p0code.`,
      );
    }
    if (thread.archived) throw new UserError("This thread is archived.");
    return thread;
  };

  const list = async () => {
    const threads = await activeThreads();
    if (threads.length === 0) return reply("No active threads.");
    const lines = threads
      .slice(0, MAX_LISTED)
      .map((thread) => `- ${titleOf(thread)}: ${escaped(statusOf(thread))}${updated(thread)}`);
    if (threads.length > MAX_LISTED) lines.push(`…and ${threads.length - MAX_LISTED} more.`);
    // Fifteen fully escaped titles can pass Discord's 2000-character limit; an embed takes 4096.
    return reply("", { embeds: [{ title: "Active threads", description: lines.join("\n") }] });
  };

  const status = async (threadId: string) => {
    const thread = await allowedThread(threadId);
    const state = thread.archived ? ", archived" : thread.settled ? ", settled" : "";
    return reply(
      [
        `${titleOf(thread)}: ${escaped(statusOf(thread))}${state}${updated(thread)}`,
        `Model: ${escaped(plain(thread.model, 80))}`,
        `Permissions: ${escaped(plain(modeLabel(thread.runtimeMode), 40))}`,
      ].join("\n"),
    );
  };

  const ask = async (interaction: Interaction, userId: string, threadId: string, change: Change) => {
    const thread = await writableThread(threadId);
    const id = crypto.randomBytes(16).toString("base64url");
    pending.set(userId, {
      id,
      change,
      thread,
      channelId: interaction.channelId,
      expiresAt: Date.now() + CONFIRM_MS,
    });
    const button = (style: number, label: string, action: string) => ({
      type: 2,
      style,
      label,
      custom_id: `${action}:${id}`,
    });
    return reply(preview(change, thread), {
      // The whole message, so what is confirmed is what is sent.
      embeds: change.kind === "send" ? [{ description: escaped(change.message) }] : [],
      components: [
        {
          type: 1,
          components: [
            button(change.kind === "stop" ? 4 : 1, "Confirm", "confirm"),
            button(2, "Cancel", "cancel"),
          ],
        },
      ],
    });
  };

  const apply = async (userId: string, { change, thread: seen, id }: Pending) => {
    // Its project, permissions or existence may have changed since the preview.
    const thread = await writableThread(seen.threadId);
    if (thread.runtimeMode !== seen.runtimeMode || thread.projectId !== seen.projectId) {
      throw new UserError("The thread changed since you asked. Run the command again.");
    }
    options.audit(`user ${userId} confirmed ${change.kind} on thread ${thread.threadId}`);
    switch (change.kind) {
      case "send": {
        const delivery = await p0code.send({
          threadId: thread.threadId,
          message: change.message,
          mode: change.mode,
          requestId: id,
        });
        return `Sent to ${titleOf(thread)} (${escaped(plain(delivery, 40))}).`;
      }
      case "stop":
        return (await p0code.stop(thread.threadId, id)) === "interrupt_requested"
          ? `Stopping ${titleOf(thread)}.`
          : `${titleOf(thread)} had no running turn. Anything queued is on hold.`;
      case "settle":
        await p0code.settle(thread.threadId);
        return `Settled ${titleOf(thread)}.`;
    }
  };

  const onCommand = async (interaction: Interaction, userId: string) => {
    const { subcommand, options: values } = readCommand(interaction);
    await discord.respond(interaction, {
      type: ResponseType.deferredMessage,
      data: { flags: EPHEMERAL },
    });
    const run = async (): Promise<Json> => {
      const threadId = values.thread?.value ?? "";
      switch (subcommand) {
        case "list":
          return list();
        case "status":
          return status(threadId);
        case "send": {
          const message = values.message?.value.trim() ?? "";
          if (message === "" || message.length > MAX_MESSAGE) {
            throw new UserError(`Write a message of 1 to ${MAX_MESSAGE} characters.`);
          }
          const mode = values.when?.value === "steer" ? "steer" : "queue";
          return ask(interaction, userId, threadId, { kind: "send", message, mode });
        }
        case "stop":
        case "settle":
          return ask(interaction, userId, threadId, { kind: subcommand });
        default:
          throw new UserError("Unknown command.");
      }
    };
    await discord.editReply(
      interaction,
      await run().catch((error) => reply(safeMessage(error))),
    );
  };

  const onButton = async (interaction: Interaction, userId: string) => {
    const [action, id] = String(interaction.data.custom_id).split(":");
    const found = pending.get(userId);
    const update = (content: string) =>
      discord.respond(interaction, { type: ResponseType.updateMessage, data: reply(content) });
    if (
      found === undefined ||
      found.id !== id ||
      found.channelId !== interaction.channelId ||
      found.expiresAt <= Date.now()
    ) {
      return update("This confirmation has expired. Run the command again.");
    }
    // Taken before any wait, so a double click cannot apply it twice.
    pending.delete(userId);
    if (action !== "confirm") return update("Cancelled.");
    // If Discord cannot be told, the change is not made.
    await update("Working…");
    await discord.editReply(
      interaction,
      reply(await apply(userId, found).catch((error) => safeMessage(error))),
    );
  };

  const onAutocomplete = async (interaction: Interaction) => {
    const { subcommand, options: values } = readCommand(interaction);
    if (suggestions === null || suggestions.at + SUGGESTIONS_MS < Date.now()) {
      suggestions = { at: Date.now(), threads: activeThreads() };
    }
    const threads = await suggestions.threads.catch(() => {
      suggestions = null;
      return [];
    });
    const typed = values.thread?.value.toLowerCase() ?? "";
    const choices = threads
      .filter(
        (thread) =>
          thread.title.toLowerCase().includes(typed) &&
          // Discord's limit for a choice's value.
          thread.threadId.length <= 100 &&
          (subcommand === "status" || Object.hasOwn(WRITABLE_MODES, thread.runtimeMode)),
      )
      .slice(0, 25)
      .map((thread) => ({ name: plain(thread.title, 100), value: thread.threadId }));
    await discord.respond(interaction, { type: ResponseType.choices, data: { choices } });
  };

  return {
    handle: async (interaction: Interaction): Promise<void> => {
      if (interaction.applicationId !== options.applicationId) return;
      const { userId } = interaction;
      if (
        interaction.guildId !== config.guildId ||
        userId === null ||
        !config.userIds.includes(userId)
      ) {
        await discord.respond(
          interaction,
          interaction.type === InteractionType.autocomplete
            ? { type: ResponseType.choices, data: { choices: [] } }
            : {
                type: ResponseType.message,
                data: { ...reply("You are not allowed to use this."), flags: EPHEMERAL },
              },
        );
        return;
      }
      switch (interaction.type) {
        case InteractionType.command:
          return onCommand(interaction, userId);
        case InteractionType.component:
          return onButton(interaction, userId);
        case InteractionType.autocomplete:
          return onAutocomplete(interaction);
      }
    },
  };
};

const readCommand = ({ data }: Interaction) => {
  const first = data.name === "p0" && Array.isArray(data.options) ? data.options[0] : undefined;
  const subcommand = isObject(first) ? first : {};
  const values: Record<"thread" | "message" | "when", { readonly value: string } | undefined> = {
    thread: undefined,
    message: undefined,
    when: undefined,
  };
  for (const option of Array.isArray(subcommand.options) ? subcommand.options : []) {
    if (!isObject(option) || typeof option.value !== "string") continue;
    if (option.name === "thread" || option.name === "message" || option.name === "when") {
      values[option.name] = { value: option.value };
    }
  }
  return { subcommand: subcommand.name, options: values };
};
