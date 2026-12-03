import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { spawn, type ChildProcess } from "node:child_process";
import { createServer } from "node:net";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import SecurityAlertsPanel from "../components/SecurityAlertsPanel";

let child: ChildProcess;
let baseUrl: string;

beforeAll(async () => {
  const socket = createServer();
  socket.listen(0, "127.0.0.1");
  await once(socket, "listening");
  const address = socket.address();
  if (!address || typeof address === "string") throw new Error("No fixture port");
  const port = address.port;
  socket.close();
  await once(socket, "close");
  baseUrl = `http://127.0.0.1:${port}`;
  child = spawn(process.execPath, [
    "--import", "tsx", "--import", "./tests/fixtures/security-alert-api.mjs", "server.ts",
  ], { env: { ...process.env, PORT: String(port), GITHUB_TOKEN: "fixture-not-a-credential" }, stdio: ["ignore", "pipe", "pipe"] });
  let output = "";
  child.stdout?.on("data", chunk => { output += String(chunk); });
  child.stderr?.on("data", chunk => { output += String(chunk); });
  for (let attempt = 0; attempt < 200; attempt += 1) {
    if (output.includes("booted clean")) return;
    if (child.exitCode !== null) throw new Error(output);
    await delay(50);
  }
  throw new Error("Dashboard fixture failed to start: " + output);
}, 15_000);

afterAll(async () => {
  if (child && child.exitCode === null && child.signalCode === null) {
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
    const html = renderToStaticMarkup(createElement(SecurityAlertsPanel, { alerts: body.ci_status.security_alerts }));
    expect(html).toContain("Security scanning is not fully enabled.");
    expect(html.match(/Not enabled/g)).toHaveLength(2);
    expect(html).not.toContain("No GitHub security alerts reported.");
  });

  it("reports a positively disabled code scanner", async () => {
    const response = await details("code-disabled");
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.ci_status.security_alerts.codeScanning).toEqual({ configured: false });
  });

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
    const html = renderToStaticMarkup(createElement(SecurityAlertsPanel, { alerts: body.ci_status.security_alerts }));
    expect(html).toContain("No GitHub security alerts reported.");
    expect(html).not.toContain("Not enabled");
  });

  it.each(["forbidden", "hidden", "unauthenticated", "rate-limited", "secondary-limit", "unavailable",
    "later-page-failure", "cycle", "foreign-link", "wrong-repository", "malformed-link", "changed-filter", "no-analysis", "non-json", "network-error", "malformed-array"])("fails closed for %s", async repo => {
    const response = await details(repo);
    expect(response.status).toBe(502);
    const body = await response.json();
    expect(body.error).toContain("unavailable check or security endpoints");
    expect(body.ci_status).toBeUndefined();
  });

  it.each(["multipage", "numeric-link"])("counts every page of alerts for %s", async repo => {
    const response = await details(repo);
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.ci_status.security_alerts.dependabot).toEqual({ configured: true, open: 101 });
    expect(body.ci_status.security_alerts.totalOpen).toBe(101);
    const html = renderToStaticMarkup(createElement(SecurityAlertsPanel, { alerts: body.ci_status.security_alerts }));
    expect(html).toContain("101 security alerts");
  });
});

describe("workspace index and GitHub GraphQL boundary", () => {
  it("includes an empty repository without inventing a commit time, sorted after nonempty repositories", async () => {
    const response = await fetch(baseUrl + "/api/github/repos");
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.repos.map((repo: { full_name: string; latest_commit_at: string | null }) => [repo.full_name, repo.latest_commit_at])).toEqual([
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
