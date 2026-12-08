import assert from "node:assert/strict";
import express from "express";
import type { Request, Response, NextFunction, RequestHandler } from "express";
import dotenv from "dotenv";
import { createServer as createViteServer } from "vite";
import pMap from "p-map";
import * as z from "zod";
import type { SecurityClassState } from "./src/types";
import { applyConditionalEtag, cacheResponse, type GithubCacheEntry, synchronizeRepoLists } from "./src/server/githubCache";
import { compareRepositoryActivity, latestCommitTimestamp, recordIndexSync } from "./src/server/githubRepoActivity";
import {
  parseCheckSuitePage,
  type PrCiStatus,
  combinePrTelemetry,
  reconcileCheckSuitePages,
  SecurityAlertCollector,
  scannerDisabledMessages,
  validReviewCommentCount,
  type SecurityPageResponse,
} from "./src/server/githubTelemetry";
import { GithubGraphqlError, readGithubResponse, readGraphqlData, readRepositoryBranchBatch, readSecurityResponse } from "./src/server/githubTransport";
import { assertValidProjectTopicName, deriveProjectTagsFromRepos } from "./src/utils/projectTopics";
import { classifyResumePacket, countUnresolvedReviewThreads, extractClosingIssueReferences } from "./src/lib/activeWork";
import {
  LocalCheckoutInventory,
  LocalCheckoutStatus,
  parseScanRootsConfig,
  scanLocalCheckouts,
} from "./src/server/localCheckouts";
import {
  CheckRunOutput,
  extractQCDoctorHealthFromCheckRuns,
  QCHealth,
  resolveQCHealthForProjection,
  unavailableQCHealth,
} from "./src/server/qcHealth";

dotenv.config();

function requireEnvVar(name: string): string {
  const value = process.env[name];
  assert(typeof value === "string" && value.trim().length > 0, `${name} is required in the process environment.`);
  return value;
}

function requirePort(name: string): number {
  const raw = requireEnvVar(name);
  const parsed = Number(raw);
  assert(Number.isInteger(parsed) && parsed > 0 && parsed < 65536, `${name} must be an integer between 1 and 65535.`);
  return parsed;
}

const PORT = requirePort("PORT");
const GITHUB_TOKEN = requireEnvVar("GITHUB_TOKEN");

const app = express();
app.use(express.json());



function asyncHandler(handler: (req: Request, res: Response) => Promise<unknown>): RequestHandler {
  return (req, res, next) => void handler(req, res).catch(next);
}

interface GithubUser {
  login: string;
  avatar_url: string;
  html_url?: string;
  name?: string;
}

interface RepoOwner {
  login: string;
}

interface RepositoryFromApi {
  id: number;
  node_id: string;
  name: string;
  full_name: string;
  description: string;
  html_url: string;
  private: boolean;
  archived: boolean;
  stargazers_count: number;
  language: string;
  owner: RepoOwner;
  updated_at: string;
  topics: string[];
  open_issues_count: number;
}

interface RepositoryForWorkspace extends RepositoryFromApi {
  latest_commit_at: string | null;
}

interface LabelFromApi {
  name: string;
  color: string;
}

interface UserFromApi {
  login: string;
  avatar_url: string;
}

interface IssueFromApi {
  number: number;
  title: string;
  body: string | null;
  state: "open" | "closed";
  html_url: string;
  user: UserFromApi;
  created_at: string;
  updated_at: string;
  comments: number;
  pull_request?: unknown;
  labels: LabelFromApi[];
}

interface PRFromApi {
  number: number;
  title: string;
  body: string | null;
  state: "open" | "closed";
  html_url: string;
  user: UserFromApi;
  created_at: string;
  updated_at: string;
  comments: number;
  labels: LabelFromApi[];
  review_comments: number;
  base: { ref: string; repo: { id: number; full_name: string } };
  head: { sha: string; ref: string };
}

interface BranchHeadCommit {
  name: string;
  commit: {
    sha: string;
    date: string;
  };
}

interface BranchRefsGraphqlData {
  repository: {
    refs: {
      pageInfo: {
        endCursor: string | null;
        hasNextPage: boolean;
      };
      nodes: BranchRefFromGraphql[];
    };
  } | null;
}

interface BranchRefFromGraphql {
  name: string;
  target: {
    __typename: string;
    oid?: string;
    committedDate?: string;
  } | null;
}

interface CommentFromApi {
  id: string | number;
  user: UserFromApi;
  body: string;
  created_at: string;
}

interface DiffFileFromApi {
  filename: string;
  status: string;
  additions: number;
  deletions: number;
  patch?: string | null;
}

interface ReviewThreadCommentAuthorFromApi {
  login: string;
  avatar_url: string;
  url?: string;
}

interface ReviewThreadCommentFromApi {
  id: string;
  body: string;
  createdAt: string;
  author: ReviewThreadCommentAuthorFromApi | null;
}

interface ReviewThreadFromApi {
  id: string;
  isResolved: boolean;
  isOutdated: boolean;
  path: string;
  line: number | null;
  startLine: number | null;
  comments: {
    nodes: ReviewThreadCommentFromApi[];
  };
}

interface PullRequestReviewThreadsGraphqlData {
  repository: {
    pullRequest: {
      reviewThreads: {
        nodes: ReviewThreadFromApi[];
      };
    } | null;
  } | null;
}

interface ResolveReviewThreadPayload {
  resolveReviewThread: {
    thread: {
      id: string;
      isResolved: boolean;
    };
  };
}

interface GitFile {
  file: string;
  status: string;
  additions: number;
  deletions: number;
  code: string | null;
}

interface SyncLog {
  id: string;
  timestamp: string;
  repo: string;
  type: "INFO" | "SUCCESS" | "WARNING" | "ERROR" | "304_HIT";
  message: string;
  rateLimitRemaining: number;
}

function requireArray<T>(value: unknown, message: string): T[] {
  assert(Array.isArray(value), message);
  return value as T[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

const syncLogs: SyncLog[] = [
  {
    id: "init",
    timestamp: new Date().toISOString(),
    repo: "System",
    type: "INFO",
    message: "GitHub PR & Issue Manager application initialized.",
    rateLimitRemaining: 5000
  }
];

let globalRateLimit = {
  limit: 5000,
  remaining: 5000,
  reset: Math.floor(Date.now() / 1000) + 3600
};

const serverRepoCache: Record<string, GithubCacheEntry> = {};
const USER_REPOS_CACHE_KEY = "user-repos";
const WORKSPACE_REPOS_CACHE_KEY = "workspace-repos";
const USER_REPOS_PAGE_PREFIX = "user-repos-page:";
const syncTimestamps: Record<string, string> = {};

function addLog(repo: string, type: SyncLog["type"], message: string) {
  const currentRateRemaining = globalRateLimit.remaining;
  syncLogs.unshift({
    id: `${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
    timestamp: new Date().toISOString(),
    repo,
    type,
    message,
    rateLimitRemaining: currentRateRemaining
  });

  if (syncLogs.length > 200) {
    syncLogs.pop();
  }

}

async function githubFetch<T>(urlPath: string, etagKey?: string): Promise<{ data: T | undefined; status: number; headers: Headers }> {
  const url = `https://api.github.com${urlPath}`;
  const headers: Record<string, string> = {
    Accept: "application/vnd.github.v3+json",
    Authorization: `Bearer ${GITHUB_TOKEN}`,
    "User-Agent": "GitHub-PR-Issue-Manager-Dashboard"
  };

  applyConditionalEtag(headers, etagKey === undefined ? undefined : serverRepoCache[etagKey]);

  const response = await fetch(url, { headers });

  const limit = response.headers.get("x-ratelimit-limit");
  const remaining = response.headers.get("x-ratelimit-remaining");
  const reset = response.headers.get("x-ratelimit-reset");
  if (limit) globalRateLimit.limit = Number(limit);
  if (remaining) globalRateLimit.remaining = Number(remaining);
  if (reset) globalRateLimit.reset = Number(reset);

  return readGithubResponse<T>(response);
}

async function githubWrite<T>(method: "PUT" | "DELETE", urlPath: string, body: unknown): Promise<{ data: T | undefined; status: number; headers: Headers }> {
  const url = `https://api.github.com${urlPath}`;
  const response = await fetch(url, {
    method,
    headers: {
      Accept: "application/vnd.github+json",
      Authorization: `Bearer ${GITHUB_TOKEN}`,
      "User-Agent": "GitHub-PR-Issue-Manager-Dashboard",
      "Content-Type": "application/json"
    },
    body: JSON.stringify(body)
  });

  const limit = response.headers.get("x-ratelimit-limit");
  const remaining = response.headers.get("x-ratelimit-remaining");
  const reset = response.headers.get("x-ratelimit-reset");
  if (limit) globalRateLimit.limit = Number(limit);
  if (remaining) globalRateLimit.remaining = Number(remaining);
  if (reset) globalRateLimit.reset = Number(reset);

  return {
    data: response.status === 204 ? void 0 : await response.json() as T,
    status: response.status,
    headers: response.headers
  };
}

async function githubGraphql<T>(query: string, variables: Record<string, unknown>): Promise<T> {
  const response = await fetch("https://api.github.com/graphql", {
    method: "POST",
    headers: {
      Accept: "application/vnd.github+json",
      Authorization: `Bearer ${GITHUB_TOKEN}`,
      "User-Agent": "GitHub-PR-Issue-Manager-Dashboard",
      "Content-Type": "application/json"
    },
    body: JSON.stringify({ query, variables })
  });

  const limit = response.headers.get("x-ratelimit-limit");
  const remaining = response.headers.get("x-ratelimit-remaining");
  const reset = response.headers.get("x-ratelimit-reset");
  if (limit) globalRateLimit.limit = Number(limit);
  if (remaining) globalRateLimit.remaining = Number(remaining);
  if (reset) globalRateLimit.reset = Number(reset);

  return readGraphqlData<T>(response);
}

const BRANCH_REF_FIELDS = `
  pageInfo { endCursor hasNextPage }
  nodes {
    name
    target {
      __typename
      ... on Commit { oid committedDate }
    }
  }
`;

const BRANCH_HEADS_QUERY = `
  query BranchHeads($owner: String!, $name: String!, $after: String) {
    repository(owner: $owner, name: $name) {
      refs(refPrefix: "refs/heads/", first: 100, after: $after) { ${BRANCH_REF_FIELDS} }
    }
  }
`;

const REPOSITORY_BRANCH_BATCH_QUERY = `
  query RepositoryBranchBatch($ids: [ID!]!) {
    nodes(ids: $ids) {
      ... on Repository {
        id
        nameWithOwner
        refs(refPrefix: "refs/heads/", first: 100) { ${BRANCH_REF_FIELDS} }
      }
    }
  }
`;

const PULL_REQUEST_REVIEW_THREADS_QUERY = `
  query PullRequestReviewThreads($owner: String!, $name: String!, $number: Int!) {
    repository(owner: $owner, name: $name) {
      pullRequest(number: $number) {
        reviewThreads(first: 100) {
          nodes {
            id
            isResolved
            isOutdated
            path
            line
            startLine
            comments(first: 1) {
              nodes {
                id
                body
                createdAt
                author {
                  login
                  avatar_url: avatarUrl
                  url
                }
              }
            }
          }
        }
      }
    }
  }
`;

const RESOLVE_REVIEW_THREAD_MUTATION = `
  mutation ResolveReviewThread($threadId: ID!) {
    resolveReviewThread(input: { threadId: $threadId }) {
      thread {
        id
        isResolved
      }
    }
  }
`;

async function fetchBranchHeadCommits(
  fullName: string,
  initial?: NonNullable<BranchRefsGraphqlData["repository"]>
): Promise<BranchHeadCommit[]> {
  requireRepoFullName(fullName);
  const [owner, name] = fullName.split("/");
  const branches: BranchHeadCommit[] = [];
  const seenCursors = new Set<string>();
  let cursor: string | null = null;
  let current = initial;
  for (;;) {
    if (!current) {
      const graphqlData: BranchRefsGraphqlData = await githubGraphql<BranchRefsGraphqlData>(BRANCH_HEADS_QUERY, { owner, name, after: cursor });
      assert(graphqlData.repository, `GitHub repository ${fullName} was not found while reading branch heads.`);
      current = graphqlData.repository;
    }
    for (const branch of current.refs.nodes) {
      assert(branch.target, `Branch ${branch.name} in ${fullName} has no target commit.`);
      assert(branch.target.__typename === "Commit", `Branch ${branch.name} in ${fullName} does not point at a commit.`);
      assert(typeof branch.target.oid === "string" && branch.target.oid.length > 0, `Branch ${branch.name} in ${fullName} is missing a commit oid.`);
      assert(typeof branch.target.committedDate === "string" && branch.target.committedDate.length > 0, `Branch ${branch.name} in ${fullName} is missing a commit date.`);
      branches.push({ name: branch.name, commit: { sha: branch.target.oid.slice(0, 8), date: branch.target.committedDate } });
    }
    const { pageInfo } = current.refs;
    if (!pageInfo.hasNextPage) return branches;
    assert(typeof pageInfo.endCursor === "string" && pageInfo.endCursor.length > 0 && !seenCursors.has(pageInfo.endCursor), `Invalid or repeated branch pagination cursor for ${fullName}.`);
    cursor = pageInfo.endCursor;
    seenCursors.add(cursor);
    current = undefined;
  }
}

function activeRepositoriesFromApi(repos: RepositoryFromApi[]): RepositoryFromApi[] {
  return repos.filter((repo) => !repo.archived);
}



type RepositoryIndexResult =
  | { ok: true; repos: RepositoryFromApi[] }
  | { ok: false; status: number };

let repositoryIndexRefresh: Promise<RepositoryIndexResult> | undefined;
let repositoryTopicRevision = 0;

async function readRepositoryIndex(): Promise<RepositoryIndexResult> {
  const revision = repositoryTopicRevision;
  const pages = new Map<string, GithubCacheEntry>();
  const repos: RepositoryFromApi[] = [];
  const ids = new Set<number>();
  let changed = false;
  for (let page = 1; ; page += 1) {
    const key = `${USER_REPOS_PAGE_PREFIX}${page}`;
    const response = await githubFetch<RepositoryFromApi[]>(`/user/repos?per_page=100&sort=full_name&page=${page}`, key);
    if (response.status !== 200 && response.status !== 304) {
      return { ok: false, status: response.status };
    }
    const cached = serverRepoCache[key];
    const data = requireArray<RepositoryFromApi>(
      response.status === 304 ? cached?.data : response.data,
      `GitHub repository page ${page} must be an array.`
    );
    assert(data.length <= 100, `GitHub repository page ${page} exceeds its requested size.`);
    for (const repo of data) {
      assert(Number.isSafeInteger(repo.id) && repo.id > 0 && !ids.has(repo.id), `Invalid or repeated GitHub repository ID on page ${page}.`);
      ids.add(repo.id);
      repos.push(repo);
    }
    if (response.status === 304) {
      assert(cached, `GitHub repository page ${page} returned 304 without a cached page.`);
      pages.set(key, cached);
    } else {
      changed = true;
      pages.set(key, cacheResponse(data, response.headers, new Date()));
    }
    if (data.length < 100) break;
  }
  if (revision !== repositoryTopicRevision) return readRepositoryIndex();
  const priorKeys = Object.keys(serverRepoCache).filter((key) => key.startsWith(USER_REPOS_PAGE_PREFIX));
  const previous = serverRepoCache[USER_REPOS_CACHE_KEY];
  if (!changed && previous && priorKeys.length === pages.size) {
    return { ok: true, repos: requireArray<RepositoryFromApi>(previous.data, "Cached repository index must be an array.") };
  }
  for (const key of priorKeys) delete serverRepoCache[key];
  for (const [key, entry] of pages) serverRepoCache[key] = entry;
  const active = activeRepositoriesFromApi(repos);
  cacheCommit(USER_REPOS_CACHE_KEY, active, new Headers());
  delete serverRepoCache[WORKSPACE_REPOS_CACHE_KEY];
  return { ok: true, repos: active };
}

function refreshRepositoryIndex(): Promise<RepositoryIndexResult> {
  if (!repositoryIndexRefresh) {
    repositoryIndexRefresh = readRepositoryIndex().finally(() => {
      repositoryIndexRefresh = undefined;
    });
  }
  return repositoryIndexRefresh;
}

const REPO_ENRICHMENT_CONCURRENCY = 4;

const REPO_BRANCH_BATCH_SIZE = 20;

type RepositoryBranchNode = NonNullable<BranchRefsGraphqlData["repository"]> & { id: string; nameWithOwner: string };

async function enrichRepositoryBatch(repos: RepositoryFromApi[]): Promise<RepositoryForWorkspace[]> {
  const ids = repos.map((repo) => {
    assert(typeof repo.node_id === "string" && repo.node_id.length > 0, `Repository ${repo.full_name} is missing its GraphQL node ID.`);
    return repo.node_id;
  });
  const result = await readRepositoryBranchBatch(ids, (batchIds) =>
    githubGraphql<{ nodes: (RepositoryBranchNode | null)[] }>(REPOSITORY_BRANCH_BATCH_QUERY, { ids: batchIds }),
  );
  const nodes = new Map<string, RepositoryBranchNode>();
  for (const node of result) {
    assert(node && !nodes.has(node.id), "Missing or repeated repository node in branch-head batch.");
    nodes.set(node.id, node);
  }
  assert(nodes.size === repos.length, "Incomplete repository branch-head batch.");
  return Promise.all(repos.map(async (repo): Promise<RepositoryForWorkspace> => {
    const initial = nodes.get(repo.node_id);
    assert(initial && initial.nameWithOwner === repo.full_name, `GitHub repository identity mismatch for ${repo.full_name}.`);
    assert(Number.isSafeInteger(repo.open_issues_count) && repo.open_issues_count >= 0, `Repository ${repo.full_name} must report a nonnegative open-issue count.`);
    const branchHeads = await fetchBranchHeadCommits(repo.full_name, initial);
    return { ...repo, latest_commit_at: latestCommitTimestamp(branchHeads, repo.full_name) };
  }));
}

async function normalizeRepositoriesForWorkspace(repos: RepositoryFromApi[]): Promise<RepositoryForWorkspace[]> {
  const active = activeRepositoriesFromApi(repos);
  const batches: RepositoryFromApi[][] = [];
  for (let start = 0; start < active.length; start += REPO_BRANCH_BATCH_SIZE) {
    batches.push(active.slice(start, start + REPO_BRANCH_BATCH_SIZE));
  }
  const enriched = await pMap(batches, enrichRepositoryBatch, { concurrency: REPO_ENRICHMENT_CONCURRENCY });
  return enriched.flat().sort(compareRepositoryActivity);
}

function requireRepoFullName(value: unknown): string {
  assert(typeof value === "string" && value.includes("/"), "Repository full name must be in owner/name form.");
  return value;
}


function parseOptionalRouteNumber(raw: string): number | undefined {
  const parsed = Number(raw);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : void 0;
}

function cacheCommit<T>(key: string, data: T, headers: Headers): void {
  serverRepoCache[key] = cacheResponse(data, headers, new Date());
}

function updateCachedRepoTopics(fullName: string, topics: string[]): void {
  repositoryTopicRevision += 1;
  for (const [key, cached] of Object.entries(serverRepoCache)) {
    if (key !== USER_REPOS_CACHE_KEY && key !== WORKSPACE_REPOS_CACHE_KEY && !key.startsWith(USER_REPOS_PAGE_PREFIX)) continue;
    const repos = requireArray<RepositoryFromApi>(cached.data, "Cached repository data must be an array.");
    const index = repos.findIndex((repo) => repo.full_name === fullName);
    if (index !== -1) {
      repos[index] = { ...repos[index], topics };
      cached.lastSynced = new Date().toISOString();
      if (key.startsWith(USER_REPOS_PAGE_PREFIX)) cached.etag = null;
    }
  }
}

interface GraphQLIssueNode {
  number: number;
  title: string;
  state: "OPEN" | "CLOSED";
  url: string;
}

interface GraphQLReviewThreadNode {
  isResolved: boolean;
  isOutdated: boolean;
  path: string;
  line: number | null;
}

interface GraphQLPRNode {
  number: number;
  title: string;
  body: string;
  url: string;
  isDraft: boolean;
  state: "OPEN" | "CLOSED" | "MERGED";
  headRefName: string;
  headRefOid: string;
  baseRefName: string;
  createdAt: string;
  updatedAt: string;
  closingIssuesReferences: {
    nodes: GraphQLIssueNode[];
  };
  reviewThreads: {
    nodes: GraphQLReviewThreadNode[];
    pageInfo: {
      hasNextPage: boolean;
    };
  };
  statusCheckRollup: {
    state: string;
  } | null;
}

interface ActiveWorkGraphQLResponse {
  repository: {
    issues: {
      nodes: GraphQLIssueNode[];
    };
    pullRequests: {
      nodes: GraphQLPRNode[];
    };
  } | null;
}

function getLocalCheckoutInventory(): LocalCheckoutInventory {
  return scanLocalCheckouts(parseScanRootsConfig(process.env.GITHUB_DASHBOARD_SCAN_ROOTS));
}

function mapGraphQLCheckState(state: string | null | undefined): "success" | "failure" | "pending" | "unknown" {
  if (state === "SUCCESS") return "success";
  if (state === "FAILURE" || state === "ERROR") return "failure";
  if (state === "PENDING" || state === "EXPECTED") return "pending";
  return "unknown";
}

const CheckRunPageSchema = z.object({
  total_count: z.number().int().nonnegative(),
  check_runs: z.array(z.object({
    id: z.number().int().positive(),
    name: z.string(),
    status: z.string(),
    conclusion: z.string().nullable(),
    output: z.object({
      title: z.string().nullish().transform((value) => value ?? undefined),
      summary: z.string().nullish().transform((value) => value ?? undefined),
      text: z.string().nullish().transform((value) => value ?? undefined),
    }).nullish().transform((value) => value ?? undefined),
  })),
});

async function fetchCheckRunsForSha(fullName: string, sha: string): Promise<CheckRunOutput[]> {
  const readPage = async (page: number) => {
    const { data, status } = await githubFetch<unknown>(`/repos/${fullName}/commits/${sha}/check-runs?per_page=100&page=${page}&filter=latest`);
    if (status !== 200) throw new Error(`GitHub check runs request failed for ${fullName}@${sha} with status ${status}.`);
    return CheckRunPageSchema.parse(data);
  };
  const first = await readPage(1);
  const runs = new Map(first.check_runs.map((run) => [run.id, run]));
  assert(runs.size === first.check_runs.length, "Duplicate GitHub check run in first page.");
  for (let page = 2; page <= Math.ceil(first.total_count / 100); page += 1) {
    const next = await readPage(page);
    assert(next.total_count === first.total_count, "GitHub check-run count changed during pagination.");
    for (const run of next.check_runs) {
      assert(!runs.has(run.id), "Duplicate GitHub check run in paginated response.");
      runs.set(run.id, run);
    }
  }
  assert(runs.size === first.total_count, "GitHub check-run pagination did not return the reported count.");
  return [...runs.values()];
}

async function fetchRepositoryActiveWork(owner: string, repo: string) {
  const query = `
    query RepositoryActiveWork($owner: String!, $repo: String!) {
      repository(owner: $owner, name: $repo) {
        issues(states: OPEN, first: 50, orderBy: {field: UPDATED_AT, direction: DESC}) {
          nodes {
            number
            title
            state
            url
          }
        }
        pullRequests(states: OPEN, first: 50, orderBy: {field: UPDATED_AT, direction: DESC}) {
          nodes {
            number
            title
            body
            url
            isDraft
            state
            headRefName
            headRefOid
            baseRefName
            createdAt
            updatedAt
            closingIssuesReferences(first: 20) {
              nodes {
                number
                title
                state
                url
              }
            }
            reviewThreads(first: 100) {
              nodes {
                isResolved
                isOutdated
                path
                line
              }
              pageInfo {
                hasNextPage
              }
            }
            statusCheckRollup {
              state
            }
          }
        }
      }
    }
  `;

  const data = await githubGraphql<ActiveWorkGraphQLResponse>(query, { owner, repo });
  if (!data.repository) {
    throw new Error(`GitHub repository ${owner}/${repo} was not found by GraphQL.`);
  }
  return data.repository;
}

function matchCheckout(inventory: LocalCheckoutInventory | null, fullName: string): LocalCheckoutStatus | null {
  return inventory?.checkouts.find((checkout) => checkout.repositoryFullName === fullName) ?? null;
}

function summarizeLocalForClassification(checkout: LocalCheckoutStatus | null) {
  return {
    exists: checkout !== null,
    dirty: checkout?.dirty ?? false,
    untracked: checkout?.untracked ?? false,
    ahead: checkout?.ahead ?? 0,
    behind: checkout?.behind ?? 0,
    detached: checkout?.detached ?? false,
    orphaned: checkout?.orphaned ?? false,
    unpushedCommitCount: checkout?.unpushedCommits.length ?? 0,
  };
}

app.get("/api/github/config", asyncHandler(async (_req, res) => {
  const { data, status } = await githubFetch<GithubUser>("/user");

  if (status === 200 && data) {
    addLog("System", "SUCCESS", `Token validated successfully. Connected as @${data.login}.`);
    return res.json({
      configured: true,
      user: {
        login: data.login,
        avatar_url: data.avatar_url,
        html_url: data.html_url,
        name: data.name
      },
      message: "Successfully synchronized with GitHub."
    });
  }

  addLog("System", "ERROR", `GitHub token validation failed with status ${status}.`);
  return res.status(status).json({ error: `GitHub token validation failed with status ${status}.` });
}));

let workspaceRefresh: { source: RepositoryFromApi[]; revision: number; promise: Promise<RepositoryForWorkspace[]> } | undefined;

async function refreshWorkspaceRepositories(repos: RepositoryFromApi[]): Promise<RepositoryForWorkspace[]> {
  const cached = serverRepoCache[WORKSPACE_REPOS_CACHE_KEY];
  if (cached && serverRepoCache[USER_REPOS_CACHE_KEY]?.data === repos) {
    return requireArray<RepositoryForWorkspace>(cached.data, "Cached workspace repository data must be an array.");
  }
  const revision = repositoryTopicRevision;
  if (workspaceRefresh?.source === repos && workspaceRefresh.revision === revision) return workspaceRefresh.promise;
  const promise = normalizeRepositoriesForWorkspace(repos).then((workspaceRepos) => {
    if (serverRepoCache[USER_REPOS_CACHE_KEY]?.data === repos && revision === repositoryTopicRevision) {
      cacheCommit(WORKSPACE_REPOS_CACHE_KEY, workspaceRepos, new Headers());
      recordIndexSync(workspaceRepos, syncTimestamps, new Date());
      addLog("All Repos list", "SUCCESS", `Fetched ${workspaceRepos.length} repositories from live GitHub API with branch-head commit activity.`);
    }
    return workspaceRepos;
  }).finally(() => {
    if (workspaceRefresh?.promise === promise) workspaceRefresh = undefined;
  });
  workspaceRefresh = { source: repos, revision, promise };
  return promise;
}

app.get("/api/github/repos", asyncHandler(async (_req, res) => {
  const index = await refreshRepositoryIndex();
  if (!index.ok) {
    addLog("All Repos list", "ERROR", `GitHub repositories request failed with status ${index.status}.`);
    return res.status(index.status).json({ error: `GitHub repositories request failed with status ${index.status}.` });
  }
  const repos = await refreshWorkspaceRepositories(index.repos);
  return res.json({ repos, projectTags: deriveProjectTagsFromRepos(repos), syncTimestamps, rateLimit: globalRateLimit });
}));

app.post("/api/github/repos/:owner/:repo/sync", asyncHandler(async (req, res) => {
  const { owner, repo } = req.params;
  const fullName = requireRepoFullName(`${owner}/${repo}`);

  const cacheKeyIssues = `issues-${fullName}`;
  const cacheKeyPrs = `prs-${fullName}`;

  const issueRes = await githubFetch<IssueFromApi[]>(`/repos/${fullName}/issues?state=open&per_page=50`, cacheKeyIssues);
  const prsRes = await githubFetch<PRFromApi[]>(`/repos/${fullName}/pulls?state=open&per_page=50`, cacheKeyPrs);

  const result = synchronizeRepoLists(serverRepoCache, syncTimestamps, fullName, issueRes, prsRes, new Date());
  if (!result.success) {
    return res.status(result.status).json({ error: result.error });
  }
  if (issueRes.status === 200) {
    addLog(fullName, "SUCCESS", "Synchronized issues.");
  } else {
    addLog(fullName, "304_HIT", "Issues delta check: returned 304 Not Modified.");
  }
  if (prsRes.status === 200) {
    addLog(fullName, "SUCCESS", "Synchronized pull requests.");
  } else {
    addLog(fullName, "304_HIT", "Pull requests delta check: returned 304 Not Modified.");
  }

  return res.json({
    success: true,
    lastSynced: result.lastSynced,
    message: "Live API synchronization performed cleanly with conditional ETags."
  });
}));

app.get("/api/github/repos/:owner/:repo/issues", asyncHandler(async (req, res) => {
  const { owner, repo } = req.params;
  const fullName = requireRepoFullName(`${owner}/${repo}`);

  const cacheKey = `issues-${fullName}`;
  const cached = serverRepoCache[cacheKey];

  const { data, status, headers } = await githubFetch<IssueFromApi[]>(`/repos/${fullName}/issues?state=open&per_page=50`, cacheKey);
  let finalIssues: IssueFromApi[] = [];

  if (status === 304 && cached) {
    const cachedIssues = requireArray<IssueFromApi>(cached.data, "Cached issue data must be an array.");
    addLog(fullName, "304_HIT", `Issues list (cached ETag hit). Served ${cachedIssues.length} issues.`);
    finalIssues = cachedIssues;
  } else if (status === 200 && data) {
    const freshIssues = requireArray<IssueFromApi>(data, "GitHub issue list must be an array.");
    cacheCommit(cacheKey, freshIssues, headers);
    addLog(fullName, "INFO", `Served ${freshIssues.length} issues from GitHub. Saved to conditional buffer.`);
    finalIssues = freshIssues;
  } else {
    addLog(fullName, "ERROR", `GitHub issues request failed with status ${status}.`);
    return res.status(status).json({ error: `GitHub issues request failed with status ${status}.` });
  }

  const issuesOnly = finalIssues.filter((item) => item.pull_request === undefined);
  return res.json(issuesOnly);
}));

app.get("/api/github/repos/:owner/:repo/prs", asyncHandler(async (req, res) => {
  const { owner, repo } = req.params;
  const fullName = requireRepoFullName(`${owner}/${repo}`);

  const cacheKey = `prs-${fullName}`;
  const cached = serverRepoCache[cacheKey];

  const { data, status, headers } = await githubFetch<PRFromApi[]>(`/repos/${fullName}/pulls?state=open&per_page=50`, cacheKey);
  let finalPrs: PRFromApi[] = [];

  if (status === 304 && cached) {
    const cachedPrs = requireArray<PRFromApi>(cached.data, "Cached PR data must be an array.");
    addLog(fullName, "304_HIT", `Pull requests (cached ETag hit). Served ${cachedPrs.length} items from memory.`);
    finalPrs = cachedPrs;
  } else if (status === 200 && data) {
    const freshPrs = requireArray<PRFromApi>(data, "GitHub PR list must be an array.");
    cacheCommit(cacheKey, freshPrs, headers);
    addLog(fullName, "INFO", `Served ${freshPrs.length} pull requests from GitHub.`);
    finalPrs = freshPrs;
  } else {
    addLog(fullName, "ERROR", `GitHub pull requests request failed with status ${status}.`);
    return res.status(status).json({ error: `GitHub pull requests request failed with status ${status}.` });
  }

  return res.json(finalPrs);
}));

app.get("/api/github/repos/:owner/:repo/branches", asyncHandler(async (req, res) => {
  const { owner, repo } = req.params;
  const fullName = requireRepoFullName(`${owner}/${repo}`);

  const cacheKey = `branches-${fullName}`;

  const finalBranches = await fetchBranchHeadCommits(fullName);
  serverRepoCache[cacheKey] = {
    etag: null,
    data: finalBranches,
    lastSynced: new Date().toISOString()
  };
  return res.json(finalBranches);
}));

app.get("/api/github/repos/:owner/:repo/issues/:number", asyncHandler(async (req, res) => {
  const { owner, repo, number } = req.params;
  const fullName = requireRepoFullName(`${owner}/${repo}`);
  const issueNumber = parseOptionalRouteNumber(number);
  if (issueNumber === undefined) {
    return res.status(400).json({ error: "Issue number must be a positive integer." });
  }

  const singleIssueRes = await githubFetch<IssueFromApi>(`/repos/${fullName}/issues/${issueNumber}`);
  if (singleIssueRes.status !== 200 || !singleIssueRes.data) {
    return res.status(singleIssueRes.status).json({ error: `GitHub issue request failed with status ${singleIssueRes.status}.` });
  }

  if (singleIssueRes.data.pull_request !== undefined) {
    return res.status(400).json({ error: "Requested resource is a pull request, not an issue." });
  }

  return res.json(singleIssueRes.data);
}));

app.get("/api/github/repos/:owner/:repo/prs/:number", asyncHandler(async (req, res) => {
  const { owner, repo, number } = req.params;
  const fullName = requireRepoFullName(`${owner}/${repo}`);
  const prNumber = parseOptionalRouteNumber(number);
  if (prNumber === undefined) {
    return res.status(400).json({ error: "Pull request number must be a positive integer." });
  }

  const singlePRRes = await githubFetch<PRFromApi>(`/repos/${fullName}/pulls/${prNumber}`);
  if (singlePRRes.status !== 200 || !singlePRRes.data) {
    return res.status(singlePRRes.status).json({ error: `GitHub PR request failed with status ${singlePRRes.status}.` });
  }

  return res.json(singlePRRes.data);
}));

app.get("/api/github/repos/:owner/:repo/issues/:number/comments", asyncHandler(async (req, res) => {
  const { owner, repo, number } = req.params;
  const fullName = requireRepoFullName(`${owner}/${repo}`);
  const issueNumber = parseOptionalRouteNumber(number);
  if (issueNumber === undefined) {
    return res.status(400).json({ error: "Issue number must be a positive integer." });
  }

  const cacheKey = `comments-${fullName}-${issueNumber}`;
  const cached = serverRepoCache[cacheKey];

  const { data, status, headers } = await githubFetch<CommentFromApi[]>(`/repos/${fullName}/issues/${issueNumber}/comments`, cacheKey);
  if (status === 304 && cached) {
    const cachedComments = requireArray<CommentFromApi>(cached.data, "Cached comments data must be an array.");
    return res.json(cachedComments);
  }

  if (status === 200 && data) {
    const freshComments = requireArray<CommentFromApi>(data, "GitHub comments response must be an array.");
    cacheCommit(cacheKey, freshComments, headers);
    return res.json(freshComments);
  }

  return res.status(status).json({ error: `GitHub comments request failed with status ${status}.` });
}));

app.post("/api/github/repos/:owner/:repo/issues/:number/comments", asyncHandler(async (req, res) => {
  const { owner, repo, number } = req.params;
  const fullName = requireRepoFullName(`${owner}/${repo}`);
  const issueNumber = parseOptionalRouteNumber(number);
  if (issueNumber === undefined) {
    return res.status(400).json({ error: "Issue number must be a positive integer." });
  }

  const requestBody: unknown = req.body;
  const body = isRecord(requestBody) ? requestBody.body : void 0;
  if (typeof body !== "string" || body.trim() === "") {
    return res.status(400).json({ error: "Empty comment body prohibited." });
  }

  const url = `https://api.github.com/repos/${fullName}/issues/${issueNumber}/comments`;
  const response = await fetch(url, {
    method: "POST",
    headers: {
      Accept: "application/vnd.github.v3+json",
      Authorization: `Bearer ${GITHUB_TOKEN}`,
      "User-Agent": "GitHub-PR-Issue-Manager-Dashboard",
      "Content-Type": "application/json"
    },
    body: JSON.stringify({ body })
  });

  if (response.status === 201) {
    const data = await response.json() as CommentFromApi;
    addLog(fullName, "SUCCESS", `Comment posted successfully to live GitHub on item #${issueNumber}.`);
    delete serverRepoCache[`comments-${fullName}-${issueNumber}`];
    return res.json(data);
  }

  const errTxt = await response.text();
  addLog(fullName, "ERROR", `Failed to post comment to live GitHub. Status code: ${response.status}.`);
  return res.status(response.status).json({ error: errTxt });
}));

app.get("/api/github/repos/:owner/:repo/prs/:number/review-threads", asyncHandler(async (req, res) => {
  const { owner, repo } = req.params;
  const { number } = req.params;
  requireRepoFullName(`${owner}/${repo}`);
  const prNumber = parseOptionalRouteNumber(number);
  if (prNumber === undefined) {
    return res.status(400).json({ error: "PR number must be a positive integer." });
  }

  const data = await githubGraphql<PullRequestReviewThreadsGraphqlData>(PULL_REQUEST_REVIEW_THREADS_QUERY, {
    owner,
    name: repo,
    number: prNumber
  });

  const reviewThreads = data.repository?.pullRequest?.reviewThreads?.nodes;
  assert(Array.isArray(reviewThreads), `Pull request review threads response was not an array for #${number}.`);

  const unresolved = reviewThreads
    .filter((thread) => !thread.isResolved)
    .map((thread) => {
      const firstComment = thread.comments?.nodes?.[0];
      if (firstComment?.author) {
        assert(typeof firstComment.author.avatar_url === "string", "Review thread author must include an avatar URL.");
      }

      return {
        id: thread.id,
        isOutdated: thread.isOutdated,
        path: thread.path,
        line: thread.line,
        startLine: thread.startLine,
        latestComment: firstComment
          ? {
              id: firstComment.id,
              body: firstComment.body,
              created_at: firstComment.createdAt,
              user: firstComment.author
                ? {
                    login: firstComment.author.login,
                    avatar_url: firstComment.author.avatar_url,
                    html_url: firstComment.author.url
                  }
                : {
                    login: "Unknown",
                    avatar_url: "",
                    html_url: ""
                  }
            }
          : null
      };
    });

  return res.json(unresolved);
}));

app.post("/api/github/repos/:owner/:repo/prs/:number/review-threads/resolve", asyncHandler(async (req, res) => {
  const { number } = req.params;
  const prNumber = parseOptionalRouteNumber(number);
  if (prNumber === undefined) {
    return res.status(400).json({ error: "PR number must be a positive integer." });
  }

  const requestBody: unknown = req.body;
  const threadId = isRecord(requestBody) ? requestBody.threadId : void 0;
  if (typeof threadId !== "string" || threadId.trim().length === 0) {
    return res.status(400).json({ error: "A non-empty threadId is required." });
  }

  const data = await githubGraphql<ResolveReviewThreadPayload>(RESOLVE_REVIEW_THREAD_MUTATION, {
    threadId
  });

  return res.json({
    id: data.resolveReviewThread.thread.id,
    isResolved: data.resolveReviewThread.thread.isResolved
  });
}));



function fetchSucceeded<T>(result: { data: T | undefined; status: number }): result is { data: T; status: number } {
  return result.status === 200 && result.data !== undefined;
}

async function fetchSecurityPage(page: URL): Promise<SecurityPageResponse | undefined> {
  return readSecurityResponse(githubFetch<unknown>(page.pathname + page.search));
}

async function loadSecurityAlerts(fullName: string, repoId: number, scanner: keyof typeof scannerDisabledMessages): Promise<SecurityClassState | undefined> {
  const endpoint = new URL(`https://api.github.com/repos/${fullName}/${scanner}/alerts?state=open&per_page=100`);
  endpoint.searchParams.sort();
  const numericPath = `/repositories/${repoId}/${scanner}/alerts`;
  const collector = new SecurityAlertCollector(endpoint, numericPath, scannerDisabledMessages[scanner]);
  let result: URL | SecurityClassState | undefined = endpoint;
  while (result instanceof URL) {
    result = collector.accept(await fetchSecurityPage(result));
  }
  return result;
}

async function loadCheckSuitePage(fullName: string, headSha: string, page: number) {
  const response = await githubFetch<unknown>(`/repos/${fullName}/commits/${headSha}/check-suites?per_page=100&page=${page}`);
  if (!fetchSucceeded(response)) return undefined;
  return parseCheckSuitePage(response.data);
}

async function loadCheckSuites(fullName: string, headSha: string) {
  const first = await loadCheckSuitePage(fullName, headSha, 1);
  if (first === undefined) return undefined;
  const pages = [first];
  for (let page = 2; page <= Math.ceil(first.total_count / 100); page += 1) {
    const next = await loadCheckSuitePage(fullName, headSha, page);
    if (next === undefined) return undefined;
    pages.push(next);
  }
  return reconcileCheckSuitePages(pages);
}

async function loadPrCiStatus(fullName: string, repoId: number, headSha: string): Promise<PrCiStatus | undefined> {
  const [dependabot, codeScanning, secretScanning, checkSuites] = await Promise.all([
    loadSecurityAlerts(fullName, repoId, "dependabot"),
    loadSecurityAlerts(fullName, repoId, "code-scanning"),
    loadSecurityAlerts(fullName, repoId, "secret-scanning"),
    loadCheckSuites(fullName, headSha)
  ]);
  return combinePrTelemetry(dependabot, codeScanning, secretScanning, checkSuites);
}


const DetailIssueSchema = z.object({
  number: z.number().int().positive(),
  title: z.string(),
  state: z.enum(["OPEN", "CLOSED"]),
  url: z.url(),
});
const DetailControlSchema = z.object({
  repository: z.object({
    pullRequest: z.object({
      headRefOid: z.string(),
      isDraft: z.boolean(),
      closingIssuesReferences: z.object({
        nodes: z.array(DetailIssueSchema),
        pageInfo: z.object({ hasNextPage: z.boolean(), endCursor: z.string().nullable() }),
      }),
      reviewThreads: z.object({ pageInfo: z.object({ hasNextPage: z.boolean() }) }),
    }),
  }),
});

async function loadPrControl(fullName: string, pr: PRFromApi) {
  const [owner, repo] = fullName.split("/");
  const query = `query PullRequestControlPlane($owner: String!, $repo: String!, $number: Int!, $after: String) {
    repository(owner: $owner, name: $repo) {
      pullRequest(number: $number) {
        headRefOid isDraft
        closingIssuesReferences(first: 100, after: $after) {
          nodes { number title state url }
          pageInfo { hasNextPage endCursor }
        }
        reviewThreads(first: 100) { pageInfo { hasNextPage } }
      }
    }
  }`;
  const readPage = async (after: string | null) => {
    const data = DetailControlSchema.parse(
      await githubGraphql<unknown>(query, { owner, repo, number: pr.number, after }),
    );
    const result = data.repository.pullRequest;
    assert(result.headRefOid === pr.head.sha, "PR head changed during detail observation.");
    return result;
  };
  const first = await readPage(null);
  const claims = new Map(first.closingIssuesReferences.nodes.map((issue) => [issue.url, issue]));
  assert(
    claims.size === first.closingIssuesReferences.nodes.length,
    "Duplicate closing issue in GitHub response.",
  );
  const cursors = new Set<string>();
  let page = first.closingIssuesReferences.pageInfo;
  while (page.hasNextPage) {
    const cursor = page.endCursor;
    assert(cursor !== null && !cursors.has(cursor), "Invalid closing-issue pagination cursor.");
    cursors.add(cursor);
    const next = await readPage(cursor);
    assert(
      next.isDraft === first.isDraft &&
        next.reviewThreads.pageInfo.hasNextPage === first.reviewThreads.pageInfo.hasNextPage,
      "PR control metadata changed during pagination.",
    );
    for (const issue of next.closingIssuesReferences.nodes) {
      assert(!claims.has(issue.url), "Duplicate closing issue in paginated GitHub response.");
      claims.set(issue.url, issue);
    }
    page = next.closingIssuesReferences.pageInfo;
  }
  const unverified: string[] = [];
  for (const ref of extractClosingIssueReferences(pr.body ?? "", fullName)) {
    if (ref.owner !== owner || ref.repo !== repo) continue;
    const url = `https://github.com/${fullName}/issues/${ref.number}`;
    if (claims.has(url)) continue;
    const response = await githubFetch<IssueFromApi>(`/repos/${fullName}/issues/${ref.number}`);
    const issue = response.data;
    if (!fetchSucceeded(response) || !issue || issue.pull_request !== undefined) {
      unverified.push(url);
      continue;
    }
    const parsed = DetailIssueSchema.safeParse({
      number: issue.number,
      title: issue.title,
      state: issue.state === "open" ? "OPEN" : issue.state === "closed" ? "CLOSED" : undefined,
      url: issue.html_url,
    });
    if (!parsed.success || parsed.data.number !== ref.number || parsed.data.url !== url) {
      unverified.push(url);
      continue;
    }
    claims.set(url, parsed.data);
  }
  return {
    is_draft: first.isDraft,
    closing_issues: [...claims.values()],
    closing_issue_claims_unverified: unverified,
    review_threads_truncated: first.reviewThreads.pageInfo.hasNextPage,
  };
}

async function loadPrQCHealth(fullName: string, headSha: string): Promise<QCHealth> {
  let checkout: LocalCheckoutStatus | null = null;
  try {
    checkout = matchCheckout(getLocalCheckoutInventory(), fullName);
  } catch (error) {
    addLog(
      fullName,
      "ERROR",
      `Local checkout inventory unavailable for PR detail: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  try {
    const checkRuns = checkout === null ? await fetchCheckRunsForSha(fullName, headSha) : [];
    return resolveQCHealthForProjection(fullName, checkout, checkRuns);
  } catch (error) {
    return unavailableQCHealth(
      fullName,
      `QC doctor observation failed: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

function buildPrDetailPayload(prNumber: number, pr: PRFromApi, prFiles: DiffFileFromApi[], ciStatus: PrCiStatus) {
  const diff = prFiles.map((file) => ({
    file: file.filename,
    status: file.status,
    additions: file.additions,
    deletions: file.deletions,
    code: file.patch === undefined ? null : file.patch
  } satisfies GitFile));

  return {
    number: prNumber,
    title: pr.title,
    body: pr.body,
    state: pr.state,
    html_url: pr.html_url,
    user: pr.user,
    created_at: pr.created_at,
    updated_at: pr.updated_at,
    labels: pr.labels,
    base_branch: pr.base.ref,
    head_branch: pr.head.ref,
    diff,
    ci_status: {
      state: ciStatus.state,
      runs: ciStatus.runs,
      review_comment_count: pr.review_comments,
      security_alerts: ciStatus.security_alerts
    }
  };
}

app.get("/api/github/repos/:owner/:repo/prs/:number/details", asyncHandler(async (req, res) => {
  const { owner, repo, number } = req.params;
  const fullName = requireRepoFullName(`${owner}/${repo}`);
  const prNumber = parseOptionalRouteNumber(number);
  if (prNumber === undefined) {
    return res.status(400).json({ error: "Pull request number must be a positive integer." });
  }

  const prDetailsRes = await githubFetch<PRFromApi>(`/repos/${fullName}/pulls/${prNumber}`);
  const filesRes = await githubFetch<DiffFileFromApi[]>(`/repos/${fullName}/pulls/${prNumber}/files`);

  if (!fetchSucceeded(prDetailsRes) || !fetchSucceeded(filesRes)) {
    addLog(fullName, "ERROR", `GitHub PR detail request failed for #${number}.`);
    return res.status(502).json({ error: "GitHub PR detail request failed." });
  }

  if (!validReviewCommentCount(prDetailsRes.data.review_comments)) {
    return res.status(502).json({ error: "GitHub PR detail response lacks a valid review-comment count." });
  }
  const headSha = prDetailsRes.data.head?.sha;
  assert(typeof headSha === "string" && headSha.length > 0, "GitHub pull request response must include head.sha.");

  const baseRepo = prDetailsRes.data.base.repo;
  if (!baseRepo || !Number.isSafeInteger(baseRepo.id) || baseRepo.id <= 0
    || typeof baseRepo.full_name !== "string" || baseRepo.full_name.toLowerCase() !== fullName.toLowerCase()) {
    return res.status(502).json({ error: "GitHub PR detail request failed due to unavailable check or security endpoints." });
  }
  const ciStatus = await loadPrCiStatus(fullName, baseRepo.id, headSha);
  if (ciStatus === undefined) {
    addLog(fullName, "ERROR", `GitHub security or check suite lookup failed for #${number}.`);
    return res.status(502).json({ error: "GitHub PR detail request failed due to unavailable check or security endpoints." });
  }

  const prFiles = requireArray<DiffFileFromApi>(filesRes.data, "PR file list must be an array.");
  const [control, qcHealth] = await Promise.all([
    loadPrControl(fullName, prDetailsRes.data),
    loadPrQCHealth(fullName, headSha),
  ]);
  return res.json({
    ...buildPrDetailPayload(prNumber, prDetailsRes.data, prFiles, ciStatus),
    ...control,
    qc_health: qcHealth,
  });
}));

app.get("/api/github/projects", asyncHandler(async (_req, res) => {
  const index = await refreshRepositoryIndex();
  if (!index.ok) return res.status(index.status).json({ error: `GitHub repository topics request failed with status ${index.status}.` });
  return res.json(deriveProjectTagsFromRepos(index.repos));
}));

app.put("/api/github/repos/:owner/:repo/topics", asyncHandler(async (req, res) => {
  const { owner, repo } = req.params;
  const fullName = requireRepoFullName(`${owner}/${repo}`);

  const requestBody: unknown = req.body;
  const topics = isRecord(requestBody) ? requestBody.topics : void 0;
  assert(Array.isArray(topics), "Repository topic update requires a topics array.");
  topics.forEach((topic) => {
    assert(typeof topic === "string", "Repository topics must be strings.");
    assertValidProjectTopicName(topic);

  });

  const response = await githubWrite<{ names: string[] }>("PUT", `/repos/${fullName}/topics`, { names: topics });
  if (response.status !== 200 || !response.data) {
    return res.status(response.status).json({ error: `GitHub topic update failed with status ${response.status}.` });
  }

  updateCachedRepoTopics(fullName, response.data.names);
  syncTimestamps[fullName] = new Date().toISOString();
  addLog(fullName, "SUCCESS", `Updated GitHub repository topics to: ${JSON.stringify(response.data.names)}.`);
  return res.json({ success: true, topics: response.data.names });
}));

app.delete("/api/github/projects/:topic", asyncHandler(async (req, res) => {
  const { topic } = req.params;
  assertValidProjectTopicName(topic);

  const index = await refreshRepositoryIndex();
  if (!index.ok) return res.status(index.status).json({ error: `GitHub repository topics request failed with status ${index.status}.` });
  const reposWithTopic = index.repos.filter((repo) => repo.topics.includes(topic));
  const updatedRepos = await pMap(
    reposWithTopic,
    async (repo): Promise<string> => {
      const nextTopics = repo.topics.filter((entry) => entry !== topic);
      const writeResponse = await githubWrite<{ names: string[] }>("PUT", `/repos/${repo.full_name}/topics`, { names: nextTopics });
      assert(
        writeResponse.status === 200 && writeResponse.data,
        `GitHub topic deletion failed for ${repo.full_name} with status ${writeResponse.status}.`
      );
      updateCachedRepoTopics(repo.full_name, writeResponse.data.names);
      syncTimestamps[repo.full_name] = new Date().toISOString();
      return repo.full_name;
    },
    { concurrency: REPO_ENRICHMENT_CONCURRENCY }
  );

  addLog("Projects", "SUCCESS", `Removed GitHub topic ${topic} from ${updatedRepos.length} repositories.`);
  return res.json({ success: true, topic, reposUpdated: updatedRepos });
}));

app.get("/api/github/rate-limit_status", (_req, res) => {
  return res.json(globalRateLimit);
});

app.get("/api/github/sync-logs", (_req, res) => {
  return res.json(syncLogs);
});

app.get("/api/local/checkouts", (req, res) => {
  try {
    return res.json(getLocalCheckoutInventory());
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    addLog("Local checkouts", "ERROR", message);
    return res.status(500).json({
      error: {
        kind: "local_checkout_config_error",
        message,
      },
    });
  }
});

app.get("/api/github/repos/:owner/:repo/active-work", asyncHandler(async (req, res) => {
  const { owner, repo } = req.params;
  const fullName = `${owner}/${repo}`;

  let inventory: LocalCheckoutInventory | null = null;
  let localConfigError: { kind: string; message: string } | null = null;
  try {
    inventory = getLocalCheckoutInventory();
  } catch (error) {
    localConfigError = {
      kind: "local_checkout_config_error",
      message: error instanceof Error ? error.message : String(error),
    };
    addLog(fullName, "ERROR", localConfigError.message);
  }

  try {
    const repository = await fetchRepositoryActiveWork(owner, repo);
    const checkout = matchCheckout(inventory, fullName);
    const issueByNumber = new Map(repository.issues.nodes.map((issue) => [issue.number, issue]));
    const enrichedPullRequests = [];
    const resumePackets = [];
    const localQCHealth = checkout ? resolveQCHealthForProjection(fullName, checkout, []) : null;
    let repositoryQCHealth = localQCHealth
      ?? unavailableQCHealth(fullName, "No qc-doctor check output or local ai-review-ci doctor payload was available.");

    for (const pr of repository.pullRequests.nodes) {
      const checkRuns = await fetchCheckRunsForSha(fullName, pr.headRefOid);
      const qcFromCheck = checkout ? null : extractQCDoctorHealthFromCheckRuns(fullName, checkRuns);
      const qcHealth = localQCHealth
        ?? qcFromCheck
        ?? unavailableQCHealth(fullName, `No qc-doctor check output was available on PR #${pr.number}.`);
      if (!localQCHealth && qcFromCheck) {
        repositoryQCHealth = qcFromCheck;
      }

      const closingIssueNumbers = new Set<number>();
      const closingIssues = [...pr.closingIssuesReferences.nodes];
      for (const issue of closingIssues) {
        closingIssueNumbers.add(issue.number);
      }
      for (const ref of extractClosingIssueReferences(pr.body || "", fullName)) {
        if (ref.owner === owner && ref.repo === repo && !closingIssueNumbers.has(ref.number)) {
          const issue = issueByNumber.get(ref.number);
          closingIssues.push(issue ?? {
            number: ref.number,
            title: `Issue #${ref.number}`,
            state: "OPEN",
            url: `https://github.com/${fullName}/issues/${ref.number}`,
          });
          closingIssueNumbers.add(ref.number);
        }
      }

      const unresolvedReviewThreads = countUnresolvedReviewThreads(pr.reviewThreads.nodes);
      const checkState = mapGraphQLCheckState(pr.statusCheckRollup?.state);
      const localClassificationInput = summarizeLocalForClassification(checkout);
      const linkedIssues = closingIssues.length > 0 ? closingIssues : [null];

      for (const linkedIssue of linkedIssues) {
        resumePackets.push({
          repository: fullName,
          issue: linkedIssue,
          pullRequest: {
            number: pr.number,
            title: pr.title,
            url: pr.url,
            state: pr.state,
            draft: pr.isDraft,
            headRefName: pr.headRefName,
            headSha: pr.headRefOid,
            baseRefName: pr.baseRefName,
          },
          local: checkout,
          qc: qcHealth,
          checkState,
          unresolvedReviewThreads,
          reviewThreadsTruncated: pr.reviewThreads.pageInfo.hasNextPage,
          classification: classifyResumePacket({
            issueState: linkedIssue ? (linkedIssue.state === "OPEN" ? "open" : "closed") : null,
            prState: pr.state === "OPEN" ? "open" : "closed",
            prDraft: pr.isDraft,
            checkState,
            unresolvedReviewThreads,
            local: localClassificationInput,
            qcGlobalStatus: qcHealth.global_status,
          }),
        });
      }

      enrichedPullRequests.push({
        ...pr,
        closingIssues,
        checkRuns: checkRuns.map((run) => ({
          name: run.name,
          status: run.status,
          conclusion: run.conclusion,
        })),
        checkState,
        unresolvedReviewThreads,
        reviewThreadsTruncated: pr.reviewThreads.pageInfo.hasNextPage,
        qc: qcHealth,
      });
    }

    return res.json({
      repository: fullName,
      local: {
        checkout,
        scanRoots: inventory?.scanRoots ?? [],
        rootErrors: inventory?.rootErrors ?? [],
        configError: localConfigError,
      },
      qc: repositoryQCHealth,
      activeWork: {
        issues: repository.issues.nodes,
        pullRequests: enrichedPullRequests,
      },
      resumePackets,
    });
  } catch (error) {
    addLog(fullName, "ERROR", `Active-work projection failed: ${error instanceof Error ? error.message : error}`);
    return res.status(500).json({ error: "GitHub active-work projection failed." });
  }
}));




app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
  const message = err instanceof Error ? err.message : String(err);
  addLog("Server", "ERROR", `Unhandled request failure: ${message}`);
  if (err instanceof GithubGraphqlError) {
    res.status(500).json({
      error: message,
      code: "github_graphql_error",
      reason: err.reason,
      upstream_status: err.upstreamStatus,
    });
    return;
  }
  res.status(500).json({ error: message });

});

async function startServer(): Promise<void> {
  const vite = await createViteServer({
    server: { middlewareMode: true },
    appType: "spa"
  });
  app.use(vite.middlewares);

  app.listen(PORT, "0.0.0.0", () => {
    console.log(`[GitHub PR Dashboard Server] booted clean on http://0.0.0.0:${PORT}`);

  });

}

await startServer();
