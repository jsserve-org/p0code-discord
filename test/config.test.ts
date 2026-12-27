import { expect, test } from "bun:test";

import { isAllowedThread, parseConfig } from "../src/config.ts";
import { CONFIG, GUILD, USER } from "./fakes.ts";

test("accepts an explicit allowlist and nothing vague", () => {
  expect(parseConfig(CONFIG)).toEqual(CONFIG);
  const bad: ReadonlyArray<unknown> = [
    null,
    [],
    {},
    { ...CONFIG, userIds: [] },
    { ...CONFIG, projectIds: [], threadIds: [] },
    { ...CONFIG, projectIds: ["*"] },
    { ...CONFIG, guildId: Number(GUILD) },
    { ...CONFIG, userIds: USER },
    { ...CONFIG, userIds: ["everyone"] },
    { ...CONFIG, allowAll: true },
    { ...CONFIG, projectIds: Array.from({ length: 26 }, (_, i) => `p${i}`) },
  ];
  for (const raw of bad) expect(() => parseConfig(raw)).toThrow();
});

test("a thread needs its project or itself on the list", () => {
  expect(isAllowedThread(CONFIG, { threadId: "t-any", projectId: "p-ok" })).toBe(true);
  expect(isAllowedThread(CONFIG, { threadId: "t-single", projectId: "p-other" })).toBe(true);
  expect(isAllowedThread(CONFIG, { threadId: "t-any", projectId: "p-other" })).toBe(false);
});
