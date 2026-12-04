import assert from "node:assert/strict";
import type { APIRequestContext, APIResponse } from "@playwright/test";
import type { SecurityAlerts, SecurityClassState } from "../../src/types";

const scannerPaths = {
  dependabot: "dependabot",
  codeScanning: "code-scanning",
  secretScanning: "secret-scanning",
} as const;

type Scanner = keyof typeof scannerPaths;
const disabledEvidence: Record<Scanner, readonly string[]> = {
  dependabot: ["Dependabot alerts are disabled for this repository."],
  codeScanning: [
    "Code scanning is not enabled for this repository.",
    "Code scanning is not enabled for this repository. Please enable code scanning in the repository settings.",
  ],
  secretScanning: ["Secret scanning is disabled on this repository."],
};

type Unavailable = { kind: "unavailable"; endpoint: string; status: number };
type ScannerTruth = { kind: "available"; state: SecurityClassState } | Unavailable;
interface SuiteTruth {
  name: string | null;
  status: string;
  conclusion: string | null;
  elapsed: string;
}
export type LivePrTruth =
  | {
      kind: "available";
      alerts: SecurityAlerts;
      state: "success" | "failure" | "pending";
      runs: SuiteTruth[];
      reviewCommentCount: number;
    }
  | Unavailable;

class GitHubTruth {
  constructor(
    private readonly request: APIRequestContext,
    private readonly headers: Record<string, string>,
  ) {}

  get(path: string) {
    const url = new URL(path, "https://api.github.com");
    assert.equal(url.origin, "https://api.github.com");
    return this.request.get(url.href, { headers: this.headers });
  }

  async pages(first: APIResponse): Promise<APIResponse[]> {
    const pages = [first];
    let current = first;
    const visited = new Set([first.url()]);
    while (current.ok()) {
      const next = current.headers().link?.match(/<([^>]+)>;\s*rel="next"/)?.[1];
      if (next === undefined) {
        break;
      }
      assert(!visited.has(next), `GitHub repeated pagination URL ${next}`);
      visited.add(next);
      current = await this.get(next);
      pages.push(current);
    }
    return pages;
  }

  async explicitlyDisabled(response: APIResponse, scanner: Scanner): Promise<boolean> {
    if (![403, 404].includes(response.status())) {
      return false;
    }
    if (response.headers()["x-ratelimit-remaining"] === "0") {
      return false;
    }
    if (response.headers()["retry-after"] !== undefined) {
      return false;
    }
    const body = (await response.json()) as { message?: string };
    return body.message !== undefined && disabledEvidence[scanner].includes(body.message);
  }

  async scanner(repo: string, scanner: Scanner): Promise<ScannerTruth> {
    const path = `/repos/${repo}/${scannerPaths[scanner]}/alerts?state=open&per_page=100`;
    const first = await this.get(path);
    if (await this.explicitlyDisabled(first, scanner)) {
      return { kind: "available", state: { configured: false } };
    }
    const ids = new Set<number>();
    for (const response of await this.pages(first)) {
      if (!response.ok()) {
        return { kind: "unavailable", endpoint: path, status: response.status() };
      }
      const rows = (await response.json()) as { number: number }[];
      assert(Array.isArray(rows), `GitHub returned a non-array for ${path}`);
      for (const row of rows) {
        assert(
          Number.isSafeInteger(row.number) && row.number > 0 && !ids.has(row.number),
          `Unreconciled alert number at ${path}`,
        );
        ids.add(row.number);
      }
    }
    return { kind: "available", state: { configured: true, open: ids.size } };
  }

  async suites(repo: string, sha: string): Promise<SuiteTruth[] | Unavailable> {
    const path = `/repos/${repo}/commits/${sha}/check-suites?per_page=100`;
    const responses = await this.pages(await this.get(path));
    const runs: SuiteTruth[] = [];
    const ids = new Set<number>();
    for (const response of responses) {
      if (!response.ok()) {
        return { kind: "unavailable", endpoint: path, status: response.status() };
      }
      const body = (await response.json()) as {
        total_count: number;
        check_suites: {
          id: number;
          app: { name: string } | null;
          status: string;
          conclusion: string | null;
        }[];
      };
      for (const suite of body.check_suites) {
        assert(!ids.has(suite.id), `GitHub repeated check suite ${suite.id}`);
        ids.add(suite.id);
        runs.push({
          name: suite.app === null ? null : suite.app.name,
          status: suite.status,
          conclusion: suite.conclusion,
          elapsed: "Active sync",
        });
      }
      if (response === responses.at(-1)) {
        assert.equal(ids.size, body.total_count);
      }
    }
    return runs;
  }
}

export async function readLivePrTelemetry(
  request: APIRequestContext,
  headers: Record<string, string>,
  repo: string,
  number: number,
): Promise<LivePrTruth> {
  const truth = new GitHubTruth(request, headers);
  const response = await truth.get(`/repos/${repo}/pulls/${number}`);
  assert(response.ok(), `GitHub PR truth failed for ${repo}#${number}: ${response.status()}`);
  const pr = (await response.json()) as { head: { sha: string }; review_comments: number };
  const [dependabot, codeScanning, secretScanning, runs] = await Promise.all([
    truth.scanner(repo, "dependabot"),
    truth.scanner(repo, "codeScanning"),
    truth.scanner(repo, "secretScanning"),
    truth.suites(repo, pr.head.sha),
  ]);
  if (dependabot.kind === "unavailable") {
    return dependabot;
  }
  if (codeScanning.kind === "unavailable") {
    return codeScanning;
  }
  if (secretScanning.kind === "unavailable") {
    return secretScanning;
  }
  if (!Array.isArray(runs)) {
    return runs;
  }
  const scanners = [dependabot.state, codeScanning.state, secretScanning.state];
  const alerts = {
    dependabot: dependabot.state,
    codeScanning: codeScanning.state,
    secretScanning: secretScanning.state,
    totalOpen: scanners.reduce((count, state) => count + (state.configured ? state.open : 0), 0),
  };
  const completed = runs.filter((run) => run.status === "completed");
  const passing = completed.filter((run) =>
    ["success", "neutral", "skipped"].includes(String(run.conclusion)),
  );
  const state =
    completed.length !== passing.length
      ? "failure"
      : passing.length === runs.length && runs.length > 0
        ? "success"
        : "pending";
  return { kind: "available", alerts, state, runs, reviewCommentCount: pr.review_comments };
}
