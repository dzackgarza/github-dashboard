import assert from "node:assert/strict";
import { Octokit } from "@octokit/core";
import { paginateRest } from "@octokit/plugin-paginate-rest";
import { RequestError } from "@octokit/request-error";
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

const PaginatedGitHub = Octokit.plugin(paginateRest);

class GitHubTruth {
  private readonly client: InstanceType<typeof PaginatedGitHub>;
  private readonly visited = new Set<string>();
  private readonly owner: string;
  private readonly repo: string;

  constructor(
    headers: Record<string, string>,
    private readonly fullName: string,
  ) {
    const [owner, repo] = fullName.split("/");
    assert(owner && repo);
    this.client = new PaginatedGitHub({
      auth: headers.Authorization,
      userAgent: headers["User-Agent"],
    });
    this.owner = owner;
    this.repo = repo;
    this.client.hook.before("request", (options) => {
      const url = new URL(this.client.request.endpoint(options).url);
      assert.equal(url.origin, "https://api.github.com");
      assert(!this.visited.has(url.href), `GitHub repeated pagination URL ${url.href}`);
      this.visited.add(url.href);
    });
    this.client.hook.error("request", (error) => {
      if (error instanceof RequestError) {
        throw new Error("Independent GitHub HTTP request failed", { cause: error });
      }
      throw error;
    });
  }

  async pull(number: number) {
    const response = await this.client.request("GET /repos/{owner}/{repo}/pulls/{pull_number}", {
      owner: this.owner,
      repo: this.repo,
      pull_number: number,
    });
    return response.data;
  }

  private explicitlyDisabled(error: RequestError, scanner: Scanner): boolean {
    const response = error.response;
    if (response === undefined || ![403, 404].includes(response.status)) {
      return false;
    }
    if (response.headers["x-ratelimit-remaining"] === "0") {
      return false;
    }
    if (response.headers["retry-after"] !== undefined) {
      return false;
    }
    const body = response.data;
    return (
      typeof body === "object" &&
      body !== null &&
      "message" in body &&
      typeof body.message === "string" &&
      disabledEvidence[scanner].includes(body.message)
    );
  }

  async scanner(scanner: Scanner): Promise<ScannerTruth> {
    const path = `/repos/${this.fullName}/${scannerPaths[scanner]}/alerts?state=open&per_page=100`;
    const route = `GET /repos/{owner}/{repo}/${scannerPaths[scanner]}/alerts` as const;
    const ids: number[] = [];
    let sawPage = false;
    try {
      for await (const response of this.client.paginate.iterator(route, {
        owner: this.owner,
        repo: this.repo,
        state: "open",
        per_page: 100,
      })) {
        sawPage = true;
        for (const row of response.data) {
          assert(
            typeof row.number === "number" && Number.isSafeInteger(row.number) && row.number > 0,
            `Invalid alert number at ${path}`,
          );
          ids.push(row.number);
        }
      }
    } catch (error) {
      if (!(error instanceof Error && error.cause instanceof RequestError)) {
        throw error;
      }
      if (!sawPage && this.explicitlyDisabled(error.cause, scanner)) {
        return { kind: "available", state: { configured: false } };
      }
      return { kind: "unavailable", endpoint: path, status: error.cause.status };
    }
    assert.equal(new Set(ids).size, ids.length, `GitHub repeated alert numbers at ${path}`);
    return { kind: "available", state: { configured: true, open: ids.length } };
  }

  async suites(sha: string): Promise<SuiteTruth[] | Unavailable> {
    const path = `/repos/${this.fullName}/commits/${sha}/check-suites?per_page=100`;
    const runs: SuiteTruth[] = [];
    const ids: number[] = [];
    const totals = new Set<number>();
    try {
      for await (const response of this.client.paginate.iterator(
        "GET /repos/{owner}/{repo}/commits/{ref}/check-suites",
        { owner: this.owner, repo: this.repo, ref: sha, per_page: 100 },
      )) {
        totals.add(response.data.total_count);
        for (const suite of response.data) {
          assert(typeof suite.id === "number" && Number.isSafeInteger(suite.id) && suite.id > 0);
          assert(typeof suite.status === "string");
          ids.push(suite.id);
          runs.push({
            name: suite.app === null ? null : suite.app.name,
            status: suite.status,
            conclusion: suite.conclusion,
            elapsed: "Active sync",
          });
        }
      }
    } catch (error) {
      if (!(error instanceof Error && error.cause instanceof RequestError)) {
        throw error;
      }
      return { kind: "unavailable", endpoint: path, status: error.cause.status };
    }
    assert.deepEqual([...totals], [ids.length]);
    assert.equal(new Set(ids).size, ids.length, `GitHub repeated check suite IDs at ${path}`);
    return runs;
  }
}

export async function readLivePrTelemetry(
  headers: Record<string, string>,
  repo: string,
  number: number,
): Promise<LivePrTruth> {
  const truth = new GitHubTruth(headers, repo);
  const pr = await truth.pull(number);
  const [dependabot, codeScanning, secretScanning, runs] = await Promise.all([
    truth.scanner("dependabot"),
    truth.scanner("codeScanning"),
    truth.scanner("secretScanning"),
    truth.suites(pr.head.sha),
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
