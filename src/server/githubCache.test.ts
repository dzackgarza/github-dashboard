import { expect, it } from "vitest";
import {
  applyConditionalEtag,
  cacheResponse,
  type GithubCacheEntry,
  synchronizeRepoLists,
} from "./githubCache";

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

const repo = "owner/repo";
const issuesKey = `issues-${repo}`;
const prsKey = `prs-${repo}`;
const now = new Date("2026-12-04T12:00:00Z");
function result(status: number, data: unknown, etag?: string) {
  const headers = new Headers();
  if (etag !== undefined) {
    headers.set("etag", etag);
  }
  return { status, data, headers };
}

it("commits both validated upstream lists to the shared cache and advances time on a later 304 sync", () => {
  const cache: Record<string, GithubCacheEntry> = {};
  const timestamps: Record<string, string> = {};
  expect(
    synchronizeRepoLists(
      cache,
      timestamps,
      repo,
      result(200, [{ number: 2 }], '"issues"'),
      result(200, [{ number: 1 }], '"prs"'),
      now,
    ),
  ).toEqual({ success: true, lastSynced: now.toISOString() });
  expect(cache[issuesKey]?.data).toEqual([{ number: 2 }]);
  expect(cache[prsKey]?.data).toEqual([{ number: 1 }]);
  const headers: Record<string, string> = {};
  applyConditionalEtag(headers, cache[prsKey]);
  expect(headers["If-None-Match"]).toBe('"prs"');
  const later = new Date("2026-12-04T12:01:00Z");
  expect(
    synchronizeRepoLists(
      cache,
      timestamps,
      repo,
      result(304, undefined),
      result(304, undefined),
      later,
    ),
  ).toEqual({ success: true, lastSynced: later.toISOString() });
  expect(cache[issuesKey]?.data).toEqual([{ number: 2 }]);
  expect(cache[prsKey]?.data).toEqual([{ number: 1 }]);
  expect(timestamps[repo]).toBe(later.toISOString());
});

it.each([
  [503, 200],
  [200, 502],
])("does not publish a partial sync for upstream HTTP %s/%s", (issuesStatus, prsStatus) => {
  const cache: Record<string, GithubCacheEntry> = {};
  const timestamps: Record<string, string> = {};
  const failed = synchronizeRepoLists(
    cache,
    timestamps,
    repo,
    result(issuesStatus, []),
    result(prsStatus, []),
    now,
  );
  expect(failed.success).toBe(false);
  expect(failed).not.toHaveProperty("lastSynced");
  expect(cache).toEqual({});
  expect(timestamps).toEqual({});
});

it.each([
  [200, { invalid: true }],
  [304, undefined],
])(
  "rejects malformed or uncached successful PR response %s without committing issues",
  (status, payload) => {
    const cache: Record<string, GithubCacheEntry> = {};
    const timestamps: Record<string, string> = {};
    expect(() =>
      synchronizeRepoLists(
        cache,
        timestamps,
        repo,
        result(200, [{ number: 2 }]),
        result(status as number, payload),
        now,
      ),
    ).toThrow("GitHub PR list must be an array");
    expect(cache).toEqual({});
    expect(timestamps).toEqual({});
  },
);
