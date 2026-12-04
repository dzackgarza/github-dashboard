import { type ChildProcess, spawn } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import SecurityAlertsPanel from "../components/SecurityAlertsPanel";

let child: ChildProcess | undefined;
let baseUrl: string;

beforeAll(async () => {
  const socket = createServer();
  socket.listen(0, "127.0.0.1");
  await once(socket, "listening");
  const address = socket.address();
  if (address === null || typeof address === "string") {
    throw new Error("No fixture port");
  }
  const port = address.port;
  socket.close();
  await once(socket, "close");
  baseUrl = `http://127.0.0.1:${port}`;
  child = spawn(
    process.execPath,
    [
      "--import",
      "tsx",
      "--import",
      new URL("../../tests/fixtures/security-alert-api.mjs", import.meta.url).href,
      "server.ts",
    ],
    {
      env: { ...process.env, PORT: String(port), GITHUB_TOKEN: "fixture-not-a-credential" },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  let output = "";
  child.stdout?.on("data", (chunk) => {
    output += String(chunk);
  });
  child.stderr?.on("data", (chunk) => {
    output += String(chunk);
  });
  for (let attempt = 0; attempt < 200; attempt += 1) {
    if (output.includes("booted clean")) {
      return;
    }
    if (child.exitCode !== null) {
      throw new Error(output);
    }
    await delay(50);
  }
  throw new Error("Dashboard fixture failed to start: " + output);
}, 15_000);

afterAll(async () => {
  if (child !== undefined && child.exitCode === null && child.signalCode === null) {
    const exited = once(child, "exit");
    child.kill("SIGTERM");
    await exited;
  }
});

function details(repo: string) {
  return fetch(`${baseUrl}/api/github/repos/fixture/${repo}/prs/1/details`);
}

describe("PR detail security telemetry", () => {
  it("reports explicit disabled scanners separately from readable zero counts", async () => {
    const response = await details("disabled");
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.ci_status.security_alerts).toEqual({
      dependabot: { configured: false },
      codeScanning: { configured: true, open: 0 },
      secretScanning: { configured: false },
      totalOpen: 0,
    });
    const html = renderToStaticMarkup(
      createElement(SecurityAlertsPanel, { alerts: body.ci_status.security_alerts }),
    );
    expect(html).toContain("Security scanning is not fully enabled.");
    expect(html.match(/Not enabled/g)).toHaveLength(2);
    expect(html).not.toContain("No GitHub security alerts reported.");
  });

  it.each(["code-disabled", "code-disabled-settings"])(
    "reports a positively disabled code scanner for %s",
    async (repo) => {
      const response = await details(repo);
      expect(response.status).toBe(200);
      const body = await response.json();
      expect(body.ci_status.security_alerts.codeScanning).toEqual({ configured: false });
    },
  );

  it("reports readable zero counts", async () => {
    const response = await details("zero");
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.ci_status.security_alerts).toEqual({
      dependabot: { configured: true, open: 0 },
      codeScanning: { configured: true, open: 0 },
      secretScanning: { configured: true, open: 0 },
      totalOpen: 0,
    });
    const html = renderToStaticMarkup(
      createElement(SecurityAlertsPanel, { alerts: body.ci_status.security_alerts }),
    );
    expect(html).toContain("No GitHub security alerts reported.");
    expect(html).not.toContain("Not enabled");
  });

  it.each([
    "forbidden",
    "hidden",
    "unauthenticated",
    "rate-limited",
    "secondary-limit",
    "unavailable",
    "later-page-failure",
    "cycle",
    "foreign-link",
    "wrong-repository",
    "malformed-link",
    "changed-filter",
    "no-analysis",
    "code-disabled-retry",
    "code-disabled-near-match",
    "non-json",
    "network-error",
    "malformed-array",
    "malformed-alert",
    "duplicate-alert",
    "overlapping-pages",
  ])("fails closed for %s", async (repo) => {
    const response = await details(repo);
    expect(response.status).toBe(502);
    const body = await response.json();
    expect(body.error).toContain("unavailable check or security endpoints");
    expect(body.ci_status).toBeUndefined();
  });

  it.each(["multipage", "numeric-link"])("counts every page of alerts for %s", async (repo) => {
    const response = await details(repo);
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.ci_status.security_alerts.dependabot).toEqual({ configured: true, open: 101 });
    expect(body.ci_status.security_alerts.totalOpen).toBe(101);
    const html = renderToStaticMarkup(
      createElement(SecurityAlertsPanel, { alerts: body.ci_status.security_alerts }),
    );
    expect(html).toContain("101 security alerts");
  });
});

describe("PR check suite telemetry", () => {
  it.each([
    ["checks-failed", "failure"],
    ["checks-pending", "pending"],
    ["checks-neutral", "success"],
    ["checks-empty", "pending"],
    ["checks-multipage", "failure"],
  ])("reports the aggregate of all check suites for %s", async (repo, state) => {
    const response = await details(repo);
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.ci_status.state).toBe(state);
  });

  it("reports the review-comment count without misrepresenting it as unresolved threads", async () => {
    const response = await details("checks-neutral");
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.ci_status.review_comment_count).toBe(5);
    expect(body.ci_status.unresolved_threads_count).toBeUndefined();
    const threads = await fetch(
      baseUrl + "/api/github/repos/fixture/checks-neutral/prs/1/review-threads",
    );
    expect(await threads.json()).toEqual([]);
    const missing = await details("missing-review-comment-count");
    expect(missing.status).toBe(502);
  });

  it("fails closed when the check suite count cannot be reconciled", async () => {
    const response = await details("checks-incomplete");
    expect(response.status).toBe(502);
    expect((await response.json()).ci_status).toBeUndefined();
  });

  it("preserves the absence of a check suite app rather than inventing a name", async () => {
    const response = await details("checks-neutral");
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.ci_status.runs[1].name).toBeNull();
  });
});

describe("workspace index and GitHub GraphQL boundary", () => {
  it("includes an empty repository without inventing a commit time, sorted after nonempty repositories", async () => {
    const response = await fetch(baseUrl + "/api/github/repos");
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(
      body.repos.map((repo: { full_name: string; latest_commit_at: string | null }) => [
        repo.full_name,
        repo.latest_commit_at,
      ]),
    ).toEqual([
      ["fixture/recent", "2026-01-01T00:00:00.000Z"],
      ["fixture/empty", null],
    ]);
  });

  it.each([
    ["html-error", "GitHub GraphQL request failed with status 502"],
    ["partial-error", "GraphQL failed"],
    ["missing-data", "GitHub GraphQL response data is missing"],
  ])("fails loudly at the actual branch route for %s", async (repo, message) => {
    const response = await fetch(baseUrl + "/api/github/repos/fixture/" + repo + "/branches");
    expect(response.status).toBe(500);
    const body = await response.json();
    expect(body.error).toContain(message);
  });
});

describe("repository sync and single-item HTTP boundaries", () => {
  it("updates the repository index timestamp on successive successful 200 responses", async () => {
    const first = await fetch(baseUrl + "/api/github/repos");
    expect(first.status).toBe(200);
    const a = (await first.json()) as { syncTimestamps: Record<string, string> };
    await delay(10);
    const second = await fetch(baseUrl + "/api/github/repos");
    expect(second.status).toBe(200);
    const b = (await second.json()) as { syncTimestamps: Record<string, string> };
    expect(Date.parse(b.syncTimestamps["fixture/recent"])).toBeGreaterThan(
      Date.parse(a.syncTimestamps["fixture/recent"]),
    );
  });

  it.each([
    ["issues", 2],
    ["prs", 1],
  ])("loads %s directly without fetching the list", async (kind, number) => {
    const response = await fetch(
      baseUrl + "/api/github/repos/fixture/single-only/" + kind + "/" + number,
    );
    expect(response.status).toBe(200);
    const body = (await response.json()) as { number: number };
    expect(body.number).toBe(number);
  });

  it.each(["issue-sync-failure", "pr-sync-failure", "invalid-sync"])(
    "rejects incomplete synchronization for %s",
    async (repo) => {
      const response = await fetch(baseUrl + "/api/github/repos/fixture/" + repo + "/sync", {
        method: "POST",
      });
      expect(response.ok).toBe(false);
      const body = (await response.json()) as { success?: boolean; lastSynced?: string };
      expect(body.success).toBeUndefined();
      expect(body.lastSynced).toBeUndefined();
      const index = await fetch(baseUrl + "/api/github/repos");
      const data = (await index.json()) as { syncTimestamps: Record<string, string> };
      expect(data.syncTimestamps["fixture/" + repo]).toBeUndefined();
    },
  );

  it("uses the same conditional cache for sync and list routes, and advances successful sync time", async () => {
    const root = baseUrl + "/api/github/repos/fixture/sync-conditional";
    const first = await fetch(root + "/sync", { method: "POST" });
    expect(first.status).toBe(200);
    const a = (await first.json()) as { success: boolean; lastSynced: string };
    expect(a.success).toBe(true);
    for (const kind of ["issues", "prs"]) {
      const list = await fetch(root + "/" + kind);
      expect(list.status).toBe(200);
      const body = (await list.json()) as { number: number }[];
      expect(body.map((item) => item.number)).toEqual([kind === "issues" ? 2 : 1]);
    }
    await delay(10);
    const second = await fetch(root + "/sync", { method: "POST" });
    expect(second.status).toBe(200);
    const b = (await second.json()) as { success: boolean; lastSynced: string };
    expect(b.success).toBe(true);
    expect(Date.parse(b.lastSynced)).toBeGreaterThan(Date.parse(a.lastSynced));
  });
});
