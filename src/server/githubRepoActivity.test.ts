import { expect, it } from "vitest";
import {
  compareRepositoryActivity,
  latestCommitTimestamp,
  recordIndexSync,
} from "./githubRepoActivity";

it("projects real branch-head timestamps, preserves an empty repository and sorts it last", () => {
  const empty = latestCommitTimestamp([], "owner/empty");
  const latest = latestCommitTimestamp(
    [
      { name: "old", commit: { date: "2025-12-31T00:00:00Z" } },
      { name: "new", commit: { date: "2026-01-01T00:00:00Z" } },
    ],
    "owner/recent",
  );
  expect(empty).toBeNull();
  expect(latest).toBe("2026-01-01T00:00:00.000Z");
  const repos = [
    { full_name: "owner/empty", latest_commit_at: empty },
    { full_name: "owner/recent", latest_commit_at: latest },
  ];
  expect(repos.sort(compareRepositoryActivity).map((repo) => repo.full_name)).toEqual([
    "owner/recent",
    "owner/empty",
  ]);
  expect(() =>
    latestCommitTimestamp([{ name: "invalid", commit: { date: "not a date" } }], "owner/invalid"),
  ).toThrow("invalid commit date");
});

it("updates index sync timestamps on successive fresh responses", () => {
  const timestamps: Record<string, string> = {};
  const repos = [{ full_name: "owner/recent" }, { full_name: "owner/empty" }];
  recordIndexSync(repos, timestamps, new Date("2026-12-04T12:00:00Z"));
  expect(timestamps).toEqual({
    "owner/recent": "2026-12-04T12:00:00.000Z",
    "owner/empty": "2026-12-04T12:00:00.000Z",
  });
  recordIndexSync(repos, timestamps, new Date("2026-12-04T12:01:00Z"));
  expect(timestamps).toEqual({
    "owner/recent": "2026-12-04T12:01:00.000Z",
    "owner/empty": "2026-12-04T12:01:00.000Z",
  });
});
