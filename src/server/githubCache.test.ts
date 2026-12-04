import { expect, it } from "vitest";
import { applyConditionalEtag, cacheResponse } from "./githubCache";

it("uses the exact upstream ETag and discards it when a fresh response lacks an ETag", () => {
  const first = cacheResponse(
    [{ number: 1 }],
    new Headers({ etag: '"first"' }),
    new Date("2026-12-04T12:00:00Z"),
  );
  const conditional: Record<string, string> = { Accept: "application/vnd.github+json" };
  applyConditionalEtag(conditional, first);
  expect(new Headers(conditional).get("if-none-match")).toBe('"first"');
  const second = cacheResponse([{ number: 2 }], new Headers(), new Date("2026-12-04T12:01:00Z"));
  const unconditional: Record<string, string> = { Accept: "application/vnd.github+json" };
  applyConditionalEtag(unconditional, second);
  expect(new Headers(unconditional).get("if-none-match")).toBeNull();
  expect(second).toEqual({
    etag: null,
    data: [{ number: 2 }],
    lastSynced: "2026-12-04T12:01:00.000Z",
  });
});
