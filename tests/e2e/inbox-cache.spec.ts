import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import { Octokit } from "@octokit/core";
import { paginateRest } from "@octokit/plugin-paginate-rest";
import {
  type APIRequestContext,
  type APIResponse,
  expect,
  type Locator,
  type Page,
  test,
} from "@playwright/test";
import * as z from "zod";
import {
  CommentSchema,
  ConfigResponseSchema,
  IssueSchema,
  PullRequestDetailSchema,
  PullRequestSchema,
} from "../../src/lib/githubPayload";
import { normalizeProjectTopicName } from "../../src/utils/projectTopics";
import { type LivePrTruth, readLivePrTelemetry } from "./github-telemetry-truth";

interface CachedInboxItem {
  number: number;
  title: string;
  state: "open" | "closed";
  created_at: string;
  updated_at: string;
  user: {
    login: string;
    avatar_url: string;
  };
  repoFullName: string;
  repoName: string;
  body: string;
  compositeId: string;
  comments?: number;
  labels: {
    name: string;
    color: string;
  }[];
  type: "issue" | "pr";
}

interface ProjectTag {
  id: string;
  name: string;
  color: string;
  repos: string[];
}

interface Repo {
  name: string;
  full_name: string;
  html_url: string;
  updated_at: string;
  latest_commit_at: string | null;
  private: boolean;
  archived: boolean;
  topics: string[];
}

interface BranchSummary {
  name: string;
  commit: {
    sha: string;
    date: string;
  };
}

interface ApiIssueLike {
  number: number;
  title: string;
  state: "open" | "closed";
  created_at: string;
  updated_at: string;
  user: {
    login: string;
    avatar_url: string;
  };
  comments: number;
  labels: {
    name: string;
    color: string;
  }[];
  body: string | null;
}

interface ApiPullRequest {
  number: number;
  title: string;
  state: "open" | "closed";
  created_at: string;
  updated_at: string;
  user: {
    login: string;
    avatar_url: string;
  };
  comments?: number;
  labels: {
    name: string;
    color: string;
  }[];
  body: string | null;
}

interface OpenPRSelection {
  owner: string;
  name: string;
  fullName: string;
  number: number;
  title: string;
}

interface OpenItemSelection {
  owner: string;
  name: string;
  fullName: string;
  number: number;
  title: string;
}

interface TemporaryPullRequestSelection extends OpenItemSelection {
  branchName: string;
}

type LabeledItemCleanup =
  | { kind: "none" }
  | { kind: "temporary-label" }
  | { kind: "temporary-pr-and-label"; branchName: string };

interface LabeledItemSelection extends OpenItemSelection {
  label: string;
  cleanup: LabeledItemCleanup;
}

interface ReposResponse {
  repos: Repo[];
  projectTags: ProjectTag[];
  syncTimestamps: Record<string, string>;
}

interface GitHubRepoDetails {
  default_branch: string;
}

interface GitHubRefResponse {
  object: {
    sha: string;
  };
}

interface GitHubPullRequestResponse {
  number: number;
  title: string;
  body: string | null;
}

function parseTimestamp(label: string, value: string): number {
  const parsed = Date.parse(value);
  if (Number.isNaN(parsed)) {
    throw new Error(`${label} is not a valid timestamp: ${value}`);
  }
  return parsed;
}

function sortableLatestCommit(repo: Repo): number {
  if (repo.latest_commit_at === null) {
    return Number.NEGATIVE_INFINITY;
  }
  return parseTimestamp(`${repo.full_name} latest_commit_at`, repo.latest_commit_at);
}

function expectedLatestCommitOrder(repos: Repo[]): string[] {
  return [...repos]
    .sort((left, right) => {
      const rightTime = sortableLatestCommit(right);
      const leftTime = sortableLatestCommit(left);
      return rightTime - leftTime || left.full_name.localeCompare(right.full_name);
    })
    .map((repo) => repo.full_name);
}

function githubApiHeaders(): Record<string, string> {
  const token = process.env.GITHUB_TOKEN;
  assert(
    typeof token === "string" && token.trim().length > 0,
    "GITHUB_TOKEN is required for live GitHub API truth.",
  );
  return {
    Accept: "application/vnd.github.v3+json",
    Authorization: `Bearer ${token}`,
    "User-Agent": "GitHub-PR-Issue-Manager-Dashboard",
  };
}

function assertResponseOk(response: APIResponse, message: string): void {
  assert(response.ok(), `${message}: HTTP ${response.status()}`);
}

function isIssueListPath(pathname: string): boolean {
  return /^\/api\/github\/repos\/[^/]+\/[^/]+\/issues(?:\?.*)?$/.test(pathname);
}

function isIssueSinglePath(pathname: string): boolean {
  return /^\/api\/github\/repos\/[^/]+\/[^/]+\/issues\/\d+$/.test(pathname);
}

function isPullListPath(pathname: string): boolean {
  return /^\/api\/github\/repos\/[^/]+\/[^/]+\/prs(?:\?.*)?$/.test(pathname);
}

function isPullSinglePath(pathname: string): boolean {
  return /^\/api\/github\/repos\/[^/]+\/[^/]+\/prs\/\d+$/.test(pathname);
}

function isIssueCommentsPath(pathname: string): boolean {
  return pathname.endsWith("/comments") || /\/issues\/\d+\/comments$/.test(pathname);
}

type ApiCallCounter = "issueSingle" | "issueList" | "issueComments" | "prSingle" | "prList";

const API_CALL_CLASSIFIERS: {
  matches: (pathname: string) => boolean;
  counter: ApiCallCounter;
}[] = [
  { matches: isIssueSinglePath, counter: "issueSingle" },
  { matches: isIssueListPath, counter: "issueList" },
  { matches: isIssueCommentsPath, counter: "issueComments" },
  { matches: isPullSinglePath, counter: "prSingle" },
  { matches: isPullListPath, counter: "prList" },
];

function classifyApiCallPath(pathname: string): ApiCallCounter | undefined {
  return API_CALL_CLASSIFIERS.find(({ matches }) => matches(pathname))?.counter;
}

test("repos endpoint exposes latest branch-head commit activity and sorts newest first", async ({
  request,
}) => {
  const reposPayload = (await (await request.get("/api/github/repos")).json()) as ReposResponse;
  const github = new (Octokit.plugin(paginateRest))({ auth: githubApiHeaders().Authorization });
  const githubRepos = await github.paginate("GET /user/repos", {
    per_page: 100,
    sort: "full_name",
  });
  const expectedActiveRepoNames = githubRepos
    .filter((repo) => !repo.archived)
    .map((repo) => repo.full_name)
    .sort((left, right) => left.localeCompare(right));
  const indexedRepoNames = reposPayload.repos
    .map((repo) => repo.full_name)
    .sort((left, right) => left.localeCompare(right));

  expect(indexedRepoNames).toEqual(expectedActiveRepoNames);
  expect(reposPayload.repos.filter((repo) => repo.archived).map((repo) => repo.full_name)).toEqual(
    [],
  );

  const indexedRepoNameSet = new Set(indexedRepoNames);
  const projectReposOutsideIndex = [
    ...new Set(reposPayload.projectTags.flatMap((tag) => tag.repos)),
  ]
    .filter((fullName) => !indexedRepoNameSet.has(fullName))
    .sort((left, right) => left.localeCompare(right));
  expect(projectReposOutsideIndex).toEqual([]);

  if (reposPayload.repos.length < 2) {
    throw new Error(
      "At least two live repositories are required to prove Explorer activity sorting.",
    );
  }

  reposPayload.repos.forEach(sortableLatestCommit);

  expect(reposPayload.repos.map((repo) => repo.full_name)).toEqual(
    expectedLatestCommitOrder(reposPayload.repos),
  );

  const witness = reposPayload.repos.find((repo) => repo.latest_commit_at !== null);
  if (!witness) {
    throw new Error(
      "No live repository with branch-head commits was available to prove latest commit activity.",
    );
  }
  const [owner, name] = witness.full_name.split("/");
  const branchesPayload = (await (
    await request.get(`/api/github/repos/${owner}/${name}/branches`)
  ).json()) as BranchSummary[];
  if (branchesPayload.length === 0) {
    throw new Error(
      `Repository ${witness.full_name} has no branches to prove latest commit activity.`,
    );
  }

  const latestBranchHeadCommit = Math.max(
    ...branchesPayload.map((branch) =>
      parseTimestamp(`${witness.full_name}/${branch.name}`, branch.commit.date),
    ),
  );
  expect(sortableLatestCommit(witness)).toBe(latestBranchHeadCommit);
});

test("repository explorer cards use latest commit ordering and omit visibility labels", async ({
  page,
  request,
}) => {
  const reposPayload = (await (await request.get("/api/github/repos")).json()) as ReposResponse;
  if (reposPayload.repos.length < 2) {
    throw new Error("At least two live repositories are required to prove Explorer card ordering.");
  }
  const expectedNames = expectedLatestCommitOrder(reposPayload.repos)
    .slice(0, Math.min(6, reposPayload.repos.length))
    .map((fullName) => {
      const repo = reposPayload.repos.find((item) => item.full_name === fullName);
      if (!repo) {
        throw new Error(
          `Expected repository ${fullName} was not present in the live repo payload.`,
        );
      }
      return repo.name;
    });

  await page.goto("/", { waitUntil: "domcontentloaded" });
  await page.getByRole("button", { name: /^Repos \d+/ }).click();

  const explorerSurface = page.locator(".dockview-theme-abyss");
  await expect(explorerSurface.getByText("Newest branch-head commits first")).toBeVisible();
  await expect(explorerSurface.getByText(/^(?:Private|Public)$/)).toHaveCount(0);
  await expect(
    explorerSurface.getByRole("heading", {
      name: expectedNames[0],
      exact: true,
    }),
  ).toBeVisible();
  await expect
    .poll(async () => explorerSurface.locator("h3").count())
    .toBeGreaterThanOrEqual(expectedNames.length);

  const visibleCardNames = (await explorerSurface.locator("h3").allTextContents())
    .map((text) => text.trim())
    .filter(Boolean)
    .slice(0, expectedNames.length);
  expect(visibleCardNames).toEqual(expectedNames);
});

test("repository and project navigation uses canonical dashboard actions and standard copy", async ({
  page,
  request,
}) => {
  const reposPayload = (await (await request.get("/api/github/repos")).json()) as ReposResponse;
  const targetRepo =
    reposPayload.repos.find((repo) => repo.latest_commit_at !== null) ?? reposPayload.repos[0];
  if (targetRepo === undefined) {
    throw new Error("At least one live repository is required to prove repository navigation.");
  }

  await page.goto("/", { waitUntil: "domcontentloaded" });

  await page.getByRole("button", { name: /^Projects \d+/ }).click();
  const explorerSurface = page.locator(".dockview-theme-abyss");
  await expect(explorerSurface.getByTestId("projects-dashboard")).toBeVisible();
  await expect(explorerSurface.getByTestId("project-card").first()).toBeVisible();
  await expect(
    explorerSurface.getByTestId("repo-card").filter({ hasText: targetRepo.name }),
  ).toHaveCount(0);

  await page.goto("/", { waitUntil: "domcontentloaded" });
  await page.getByRole("button", { name: /^Repos \d+/ }).click();

  await expect(explorerSurface.getByPlaceholder("Search repositories")).toBeVisible();
  await expect(explorerSurface.getByText("Fuzzy match / character subsequence")).toHaveCount(0);

  const firstRepoCard = explorerSurface.locator("[data-testid='repo-card']").first();
  await expect(firstRepoCard).toBeVisible();
  await expect(
    firstRepoCard.getByRole("button", { name: /^Open repository dashboard/ }),
  ).toBeVisible();
  await expect(firstRepoCard.getByRole("img")).toHaveCount(0);

  await firstRepoCard.getByRole("button", { name: /^Open repository dashboard/ }).click();
  await expect(explorerSurface.getByText("Last updated:")).toBeVisible();
  await expect(explorerSurface.getByText("Sync:")).toHaveCount(0);
  await expect(explorerSurface.getByText("Pull Request Branches")).toHaveCount(0);
  await expect(explorerSurface.getByText("Active Branches")).toHaveCount(0);
  await expect(explorerSurface.getByText(/^PRs \(/)).toBeVisible();
  await expect(explorerSurface.getByText(/^Branches \(/)).toBeVisible();
});

test("repo and project cards use the canonical assignment dialog without body navigation", async ({
  page,
  request,
}) => {
  const reposPayload = (await (await request.get("/api/github/repos")).json()) as ReposResponse;
  const targetRepo = reposPayload.repos[0];
  if (targetRepo === undefined) {
    throw new Error("At least one live repository is required to prove canonical card behavior.");
  }
  const projectName = `e2e-card-dialog-${Date.now()}`;
  const projectTopic = normalizeProjectTopicName(projectName);

  try {
    await addTopicToRepo(request, targetRepo, projectTopic);
    await page.goto("/", { waitUntil: "domcontentloaded" });
    await page.getByRole("button", { name: /^Repos \d+/ }).click();
    const explorerSurface = page.locator(".dockview-theme-abyss");

    await expect(explorerSurface.getByTestId("repo-card-project-select")).toHaveCount(0);
    await expect(explorerSurface.getByTestId("repo-dashboard-project-select")).toHaveCount(0);

    const repoCard = explorerSurface
      .getByTestId("repo-card")
      .filter({ hasText: targetRepo.name })
      .first();
    await expect(repoCard).toBeVisible();
    await expect(repoCard.getByRole("button", { name: "Manage projects" })).toBeVisible({
      timeout: 5_000,
    });
    await repoCard.getByRole("button", { name: "Manage projects" }).click();
    await expect(page.getByTestId("project-assignment-dialog")).toBeVisible();
    await page.getByRole("button", { name: "Cancel assignment" }).click();

    await repoCard.getByRole("button", { name: /^Open repository dashboard/ }).click();
    await expect(explorerSurface.getByRole("button", { name: "Manage projects" })).toBeVisible({
      timeout: 5_000,
    });
    await explorerSurface.getByRole("button", { name: "Manage projects" }).click();
    await expect(page.getByTestId("project-assignment-dialog")).toBeVisible();
    await page.getByRole("button", { name: "Cancel assignment" }).click();

    await page.getByRole("button", { name: projectTopic }).first().click();
    const projectRepoCard = explorerSurface
      .getByTestId("repo-card")
      .filter({ hasText: targetRepo.full_name })
      .first();
    await expect(projectRepoCard).toBeVisible();
    await projectRepoCard.click();
    await expect(explorerSurface.getByTestId("project-dashboard")).toBeVisible();
    await expect(explorerSurface.getByText("Project Repositories")).toBeVisible();
  } finally {
    await request.delete(`/api/github/projects/${projectTopic}`);
  }
});

test("project creation refuses empty and invalid topic names on a live repository", async ({
  page,
  request,
}) => {
  const response = await request.get("/api/github/repos");
  assertResponseOk(response, "Repository index for project validation");
  const repos = (await response.json()) as ReposResponse;
  const repo = repos.repos[0];
  assert(repo !== undefined, "Project validation requires a live repository");
  await page.goto("/", { waitUntil: "domcontentloaded" });
  await page.getByRole("button", { name: /^Repos \d+/ }).click();
  const card = page.getByTestId("repo-card").filter({ hasText: repo.full_name }).first();
  await card.getByRole("button", { name: "Manage projects" }).click();
  const dialog = page.getByTestId("project-assignment-dialog");
  const input = dialog.getByTestId("project-assignment-create-input");
  const submit = dialog.getByTestId("project-assignment-create-button");
  await expect(submit).toBeDisabled();
  await input.fill("  ");
  await expect(submit).toBeDisabled();
  await input.press("Enter");
  await expect(dialog).toBeVisible();
  await input.fill("!!!");
  await submit.click();
  await expect(dialog.getByRole("alert")).toContainText("Invalid GitHub topic");
  await expect(dialog).toBeVisible();
});

test("workspace breadcrumbs open parent dashboards through workspace tabs", async ({
  page,
  request,
}) => {
  const reposPayload = (await (await request.get("/api/github/repos")).json()) as ReposResponse;
  const selectedIssue = await discoverOpenIssue(request);
  if (!selectedIssue) {
    throw new Error("No open issue fixture found for workspace breadcrumb proof.");
  }
  const targetRepo = reposPayload.repos.find((repo) => repo.full_name === selectedIssue.fullName);
  if (targetRepo === undefined) {
    throw new Error(
      `Issue repository ${selectedIssue.fullName} was not present in the repository index.`,
    );
  }
  const projectName = `e2e-breadcrumb-${Date.now()}`;
  const projectTopic = normalizeProjectTopicName(projectName);

  try {
    await addTopicToRepo(request, targetRepo, projectTopic);

    await page.goto("/", { waitUntil: "domcontentloaded" });
    await page.getByRole("button", { name: /^Repos \d+/ }).click();
    const explorerSurface = page.locator(".dockview-theme-abyss");

    await page
      .getByTestId(`sidebar-repo-${normalizedRepoTestId(selectedIssue.fullName)}`)
      .click({ button: "right" });
    await page.getByRole("menuitem", { name: "Open Repo Dashboard" }).click();
    const repoBreadcrumbs = explorerSurface.getByTestId("workspace-breadcrumbs");
    await expect(repoBreadcrumbs.getByRole("button", { name: "Repositories" })).toBeVisible();
    await repoBreadcrumbs.getByRole("button", { name: "Repositories" }).click();
    await expect(explorerSurface.getByPlaceholder("Search repositories")).toBeVisible();

    await page.getByRole("button", { name: projectTopic }).first().click();
    const projectBreadcrumbs = explorerSurface.getByTestId("workspace-breadcrumbs");
    await expect(projectBreadcrumbs.getByRole("button", { name: "Projects" })).toBeVisible();
    await projectBreadcrumbs.getByRole("button", { name: "Projects" }).click();
    await expect(explorerSurface.getByTestId("projects-dashboard")).toBeVisible();

    await page
      .getByTestId(`sidebar-repo-${normalizedRepoTestId(selectedIssue.fullName)}`)
      .click({ position: { x: 8, y: 8 } });
    await page
      .getByTestId(`sidebar-subfolder-${normalizedRepoTestId(selectedIssue.fullName)}-issues`)
      .click();
    await page
      .getByTestId(
        `sidebar-issue-${normalizedRepoTestId(selectedIssue.fullName)}-${selectedIssue.number}`,
      )
      .click();
    const issueBreadcrumbs = page.getByTestId("workspace-breadcrumbs");
    await expect(issueBreadcrumbs.getByRole("button", { name: "Repositories" })).toBeVisible();
    await expect(
      issueBreadcrumbs.getByRole("button", { name: selectedIssue.fullName }),
    ).toBeVisible();
    await issueBreadcrumbs.getByRole("button", { name: selectedIssue.fullName }).click();
    await expect(explorerSurface.getByText("Last updated:")).toBeVisible();
  } finally {
    await request.delete(`/api/github/projects/${projectTopic}`);
  }
});

test("sidebar context menus own tree actions and topic deletion", async ({ page, request }) => {
  const reposResponse = (await (await request.get("/api/github/repos")).json()) as ReposResponse;
  const projectName = `e2e-sidebar-menu-${Date.now()}`;
  const projectTopic = normalizeProjectTopicName(projectName);
  const projectRepo = reposResponse.repos[0]?.full_name;
  if (projectRepo === null || projectRepo.length === 0) {
    throw new Error("At least one live repository is required to prove sidebar context menus.");
  }
  let projectCreated = false;

  try {
    await page.goto("/", { waitUntil: "domcontentloaded" });
    await page.getByRole("button", { name: /^Repos \d+/ }).click();

    await expect(page.getByTestId("sidebar-all-repos-header")).toBeVisible();
    await page.getByTestId("sidebar-all-repos-header").click({ button: "right" });
    await expect(page.getByRole("menuitem", { name: "Open Repositories Dashboard" })).toBeVisible();
    await expect(page.getByRole("menuitem", { name: "Expand all repos" })).toBeVisible();
    await expect(page.getByRole("menuitem", { name: "Collapse all repos" })).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(page.getByRole("menuitem", { name: "Open Repositories Dashboard" })).toHaveCount(
      0,
    );

    await createProjectFromAssignmentDialog(page, projectRepo, projectName);
    await expect
      .poll(
        async () => {
          const tags = (await (await request.get("/api/github/projects")).json()) as ProjectTag[];
          return tags.some((tag) => tag.id === projectTopic);
        },
        { timeout: 30_000 },
      )
      .toBe(true);
    projectCreated = true;

    await expect(page.getByTestId("sidebar-projects-header")).toBeVisible();
    await page.getByTestId("sidebar-projects-header").click({ button: "right" });
    await expect(page.getByRole("menuitem", { name: "Open Projects Dashboard" })).toBeVisible();
    await expect(page.getByRole("menuitem", { name: "Expand all projects" })).toBeVisible();
    await expect(page.getByRole("menuitem", { name: "Collapse all projects" })).toBeVisible();
    await page.keyboard.press("Escape");

    const projectRow = page.getByTestId(`sidebar-project-${projectTopic}`);
    await expect(projectRow).toBeVisible({ timeout: 30_000 });
    await projectRow.scrollIntoViewIfNeeded();
    await projectRow.click({ button: "right" });
    const manageProject = page.getByRole("menuitem", {
      name: "Manage Project",
    });
    await expect(manageProject).toBeVisible({ timeout: 5_000 });
    await manageProject.click();
    const projectDialog = page.getByTestId("project-assignment-dialog");
    await expect(
      projectDialog.getByRole("button", {
        name: "Remove topic from all repos",
      }),
    ).toBeVisible();
    await expect(page.locator("text=Create topics from a repository menu")).toHaveCount(0);
    await projectDialog.getByRole("button", { name: "Remove topic from all repos" }).click();
    await expect
      .poll(
        async () => {
          const tags = (await (await request.get("/api/github/projects")).json()) as ProjectTag[];
          return tags.some((tag) => tag.id === projectTopic);
        },
        { timeout: 30_000 },
      )
      .toBe(false);
    projectCreated = false;
  } finally {
    if (projectCreated) {
      await request.delete(`/api/github/projects/${projectTopic}`);
    }
  }
});

test("inbox exposes label filtering without redundant open-state or avatar chrome", async ({
  page,
}) => {
  await page.goto("/", { waitUntil: "domcontentloaded" });
  await expect(page.getByTestId("github-user-avatar")).toHaveCount(0);
  await expect(page.getByText("Open Issues")).toHaveCount(0);
  await expect(page.getByText("Open PRs")).toHaveCount(0);

  const labelFilter = page.getByTestId("inbox-label-filter");
  await expect(labelFilter).toBeVisible();
  const renderedLabel = page.getByTestId("inbox-item-label").first();
  await expect(renderedLabel).toBeVisible({ timeout: 60_000 });
  const labelText = (await renderedLabel.textContent())?.trim();
  assert(
    typeof labelText === "string" && labelText.length > 0,
    "Rendered inbox label text is required to prove label filtering.",
  );

  await labelFilter.selectOption(labelText);
  const filteredItem = page.locator("[data-testid^='inbox-item-']").first();
  await expect(filteredItem).toBeVisible();
  await expect(
    filteredItem.getByTestId("inbox-item-label").filter({ hasText: labelText }).first(),
  ).toBeVisible();
  await expect(page.getByText(/^Showing \d+ items$/)).toBeVisible();
});

test.describe("live label filter proof", () => {
  const cleanupItems: LabeledItemSelection[] = [];
  let cleanupTopic: string | undefined;

  test.afterEach(async ({ playwright, baseURL }) => {
    assert(
      typeof baseURL === "string" && baseURL.length > 0,
      "The live label test requires its configured base URL.",
    );
    const cleanupRequest = await playwright.request.newContext({ baseURL });
    try {
      const operations = cleanupItems
        .splice(0)
        .map((item) => removeTemporaryLabel(cleanupRequest, item));
      if (cleanupTopic !== undefined) {
        const topic = cleanupTopic;
        cleanupTopic = undefined;
        operations.push(
          cleanupRequest.delete(`/api/github/projects/${topic}`).then((response) => {
            assertResponseOk(response, `Unable to remove temporary project topic ${topic}`);
          }),
        );
      }
      const outcomes = await Promise.allSettled(operations);
      const failures = outcomes.flatMap((outcome) =>
        outcome.status === "rejected" ? [outcome.reason] : [],
      );
      if (failures.length > 0) {
        throw new AggregateError(failures, "Live label proof cleanup failed.");
      }
    } finally {
      await cleanupRequest.dispose();
    }
  });

  test("shared label filters constrain inbox repo and project issue and PR lists", async ({
    page,
    request,
  }) => {
    const labeledIssue = await discoverLabeledIssue(request);
    cleanupItems.push(labeledIssue);
    const labeledPR = await discoverLabeledPullRequest(request);
    cleanupItems.push(labeledPR);
    const reposPayload = (await (await request.get("/api/github/repos")).json()) as ReposResponse;
    const projectName = `e2e-label-filter-${Date.now()}`;
    const projectTopic = normalizeProjectTopicName(projectName);
    cleanupTopic = projectTopic;
    const projectRepoNames = [...new Set([labeledIssue.fullName, labeledPR.fullName])];

    for (const repoFullName of projectRepoNames) {
      const repo = reposPayload.repos.find((item) => item.full_name === repoFullName);
      assert(
        repo,
        `Repository ${repoFullName} must exist in indexed repos for label filter setup.`,
      );
      await addTopicToRepo(request, repo, projectTopic);
    }

    await page.goto("/", { waitUntil: "domcontentloaded" });

    const inboxLabelFilter = page.getByTestId("inbox-label-filter");
    await inboxLabelFilter.selectOption(labeledIssue.label);
    await assertVisibleRowsCarryLabel(
      page.locator("[data-testid^='inbox-item-issue-'], [data-testid^='inbox-item-pr-']"),
      "inbox-item-label",
      labeledIssue.label,
    );

    await page.getByRole("button", { name: /^Repos \d+/ }).click();
    const explorerSurface = page.locator(".dockview-theme-abyss");

    await page
      .getByTestId(`sidebar-repo-${normalizedRepoTestId(labeledIssue.fullName)}`)
      .click({ button: "right" });
    await page.getByRole("menuitem", { name: "Open Repo Dashboard" }).click();
    const repoIssuesLabelFilter = explorerSurface.getByTestId("repo-issues-label-filter");
    await expect(repoIssuesLabelFilter).toBeVisible({ timeout: 5_000 });
    await repoIssuesLabelFilter.selectOption(labeledIssue.label);
    await assertVisibleRowsCarryLabel(
      explorerSurface.getByTestId("repo-issue-row"),
      "issue-row-label",
      labeledIssue.label,
    );

    await page
      .getByTestId(`sidebar-repo-${normalizedRepoTestId(labeledPR.fullName)}`)
      .click({ button: "right" });
    await page.getByRole("menuitem", { name: "Open Repo Dashboard" }).click();
    const repoPrsLabelFilter = explorerSurface.getByTestId("repo-prs-label-filter");
    await expect(repoPrsLabelFilter).toBeVisible({ timeout: 5_000 });
    await repoPrsLabelFilter.selectOption(labeledPR.label);
    await assertVisibleRowsCarryLabel(
      explorerSurface.getByTestId("repo-pr-row"),
      "pr-row-label",
      labeledPR.label,
    );

    await expect(page.getByRole("button", { name: projectTopic }).first()).toBeVisible({
      timeout: 45_000,
    });
    await page.getByRole("button", { name: projectTopic }).first().click();

    const projectIssuesLabelFilter = explorerSurface.getByTestId("project-issues-label-filter");
    await expect(projectIssuesLabelFilter).toBeVisible({ timeout: 5_000 });
    await projectIssuesLabelFilter.selectOption(labeledIssue.label);
    await assertVisibleRowsCarryLabel(
      explorerSurface.getByTestId("project-issue-row"),
      "issue-row-label",
      labeledIssue.label,
    );

    const projectPrsLabelFilter = explorerSurface.getByTestId("project-prs-label-filter");
    await expect(projectPrsLabelFilter).toBeVisible({ timeout: 5_000 });
    await projectPrsLabelFilter.selectOption(labeledPR.label);
    await assertVisibleRowsCarryLabel(
      explorerSurface.getByTestId("project-pr-row"),
      "pr-row-label",
      labeledPR.label,
    );
  });
});

test("project mutation toasts show a spinner while the background topic write is running", async ({
  page,
  request,
}) => {
  const reposResponse = (await (await request.get("/api/github/repos")).json()) as ReposResponse;
  const projectName = `e2e-toast-${Date.now()}`;
  const projectTopic = normalizeProjectTopicName(projectName);
  const projectRepo = reposResponse.repos[0].full_name;
  let releaseTopicWrite: () => void = () => {};
  const topicWriteGate = new Promise<void>((resolve) => {
    releaseTopicWrite = resolve;
  });

  await page.route(/\/api\/github\/repos\/[^/]+\/[^/]+\/topics$/, async (route) => {
    await topicWriteGate;
    await route.continue();
  });

  try {
    await page.goto("/", { waitUntil: "domcontentloaded" });
    await page.getByRole("button", { name: /^Repos \d+/ }).click();
    const dialog = await openSidebarAssignmentDialog(page, projectRepo);
    await dialog.getByTestId("project-assignment-create-input").fill(projectName);
    await dialog.getByTestId("project-assignment-create-button").click();

    const savingToast = page
      .getByText("Saving")
      .locator("xpath=ancestor::div[contains(@class, 'border')][1]");
    await expect(savingToast).toBeVisible();
    await expect(savingToast.locator(".animate-spin")).toHaveCount(1);
  } finally {
    releaseTopicWrite();
    await expect
      .poll(
        async () => {
          const tags = (await (await request.get("/api/github/projects")).json()) as ProjectTag[];
          return tags.some((tag) => tag.id === projectTopic);
        },
        { timeout: 45_000 },
      )
      .toBe(true);
    await request.delete(`/api/github/projects/${projectTopic}`);
  }
});

test("initial repo load shows a spinner toast until the repository index arrives", async ({
  page,
}) => {
  let releaseRepos: () => void = () => {};
  let repoIndexRequests = 0;
  const repoIndexGate = new Promise<void>((resolve) => {
    releaseRepos = resolve;
  });

  await page.route("**/api/github/repos", async (route) => {
    repoIndexRequests += 1;
    await repoIndexGate;
    await route.continue();
  });

  try {
    await page.goto("/", { waitUntil: "domcontentloaded" });
    await expect.poll(() => repoIndexRequests).toBeGreaterThan(0);

    const loadingToast = page.getByTestId("initial-repo-loading-toast");
    await expect(loadingToast).toBeVisible();
    await expect(loadingToast.locator(".animate-spin")).toHaveCount(1);

    releaseRepos();
    await expect(loadingToast).toHaveCount(0);
  } finally {
    releaseRepos();
  }
});

async function provePrTelemetry(
  request: APIRequestContext,
  selection: OpenPRSelection,
): Promise<LivePrTruth> {
  const truth = await readLivePrTelemetry(githubApiHeaders(), selection.fullName, selection.number);
  const response = await request.get(
    `/api/github/repos/${selection.fullName}/prs/${selection.number}/details`,
  );
  if (truth.kind === "unavailable") {
    expect(
      response.status(),
      `${selection.fullName}#${selection.number}: GitHub ${truth.endpoint} returned ${truth.status}`,
    ).toBe(502);
    expect(await response.json()).toEqual({
      error: "GitHub PR detail request failed due to unavailable check or security endpoints.",
    });
    return truth;
  }
  assertResponseOk(response, `Live PR telemetry for ${selection.fullName}#${selection.number}`);
  const body = (await response.json()) as { ci_status: unknown };
  expect(body.ci_status).toEqual({
    security_alerts: truth.alerts,
    state: truth.state,
    runs: truth.runs,
    review_comment_count: truth.reviewCommentCount,
  });
  return truth;
}

async function* liveOpenPullRequests(request: APIRequestContext): AsyncGenerator<OpenPRSelection> {
  const repos = await request.get("/api/github/repos");
  assertResponseOk(repos, "Live dashboard repository index");
  const reposPayload = (await repos.json()) as ReposResponse;
  const counts = new Map<string, number>();
  let login = "";
  let cursor: string | null = null;
  do {
    const result: {
      viewer: {
        login: string;
        repositories: {
          nodes: { nameWithOwner: string; pullRequests: { totalCount: number } }[];
          pageInfo: { hasNextPage: boolean; endCursor: string | null };
        };
      };
    } = await liveGraphQL(
      request,
      `query ($cursor: String) {
      viewer {
        login
        repositories(first: 100, after: $cursor, affiliations: [OWNER, COLLABORATOR, ORGANIZATION_MEMBER]) {
          nodes { nameWithOwner pullRequests(states: OPEN) { totalCount } }
          pageInfo { hasNextPage endCursor }
        }
      }
    }`,
      { cursor },
    );
    login = result.viewer.login;
    for (const repo of result.viewer.repositories.nodes) {
      counts.set(repo.nameWithOwner, repo.pullRequests.totalCount);
    }
    const page = result.viewer.repositories.pageInfo;
    assert(!page.hasNextPage || (page.endCursor !== null && page.endCursor !== cursor));
    cursor = page.hasNextPage ? page.endCursor : null;
  } while (cursor !== null);
  assert(login, "Live GitHub viewer login is required for witness ordering");
  const priority = (repo: Repo): number => {
    const count = counts.get(repo.full_name);
    const owned = repo.full_name.startsWith(`${login}/`);
    if (count === 0) {
      return 4;
    }
    if (count === undefined) {
      return owned ? 2 : 3;
    }
    return owned ? 0 : 1;
  };
  const ordered = [...reposPayload.repos].sort((a, b) => priority(a) - priority(b));
  for (const group of [
    ordered.filter((repo) => priority(repo) < 4),
    ordered.filter((repo) => priority(repo) === 4),
  ]) {
    const queues: OpenPRSelection[][] = [];
    for (const repo of group) {
      const [owner, name] = repo.full_name.split("/");
      const response = await request.get(`/api/github/repos/${owner}/${name}/prs`);
      assertResponseOk(response, `Live dashboard PR list for ${repo.full_name}`);
      const prsPayload = (await response.json()) as ApiPullRequest[];
      assert(Array.isArray(prsPayload), `PR list for ${repo.full_name} is not an array`);
      const selections = prsPayload.map((pr) => ({
        owner,
        name,
        fullName: repo.full_name,
        number: pr.number,
        title: pr.title,
      }));
      const first = selections.shift();
      if (first !== undefined) {
        yield first;
      }
      if (selections.length > 0) {
        queues.push(selections);
      }
    }
    while (queues.length > 0) {
      for (let index = 0; index < queues.length; ) {
        const selection = queues[index].shift();
        assert(selection);
        yield selection;
        if (queues[index].length === 0) {
          queues.splice(index, 1);
        } else {
          index += 1;
        }
      }
    }
  }
}

async function discoverOpenPullRequest(
  request: APIRequestContext,
  requireAvailableDetails = false,
): Promise<OpenPRSelection | null> {
  for await (const selection of liveOpenPullRequests(request)) {
    if (!requireAvailableDetails) {
      return selection;
    }
    if ((await provePrTelemetry(request, selection)).kind === "available") {
      return selection;
    }
  }
  return null;
}

async function discoverOpenIssue(request: APIRequestContext): Promise<OpenItemSelection | null> {
  const reposPayload = (await (await request.get("/api/github/repos")).json()) as ReposResponse;
  for (const repo of reposPayload.repos) {
    const [owner, name] = repo.full_name.split("/");
    const issuesPayload = (await (
      await request.get(`/api/github/repos/${owner}/${name}/issues`)
    ).json()) as ApiIssueLike[] | { error: string };
    if (
      Array.isArray(issuesPayload) &&
      issuesPayload.length > 0 &&
      isApiIssueLike(issuesPayload[0])
    ) {
      return {
        owner,
        name,
        fullName: repo.full_name,
        number: issuesPayload[0].number,
        title: issuesPayload[0].title,
      };
    }
  }
  return null;
}

function isIssueUserLike(value: unknown): boolean {
  if (value === null || typeof value !== "object") {
    return false;
  }
  const user = value as Record<string, unknown>;
  return typeof user.login === "string" && typeof user.avatar_url === "string";
}

function isIssueLabelLike(value: unknown): boolean {
  if (value === null || typeof value !== "object") {
    return false;
  }
  const label = value as Record<string, unknown>;
  return typeof label.name === "string" && typeof label.color === "string";
}

const ISSUE_SCALAR_TYPES: Record<string, "string" | "number"> = {
  number: "number",
  title: "string",
  created_at: "string",
  updated_at: "string",
  comments: "number",
};

function hasIssueScalarFields(item: Record<string, unknown>): boolean {
  const typedScalarsValid = Object.entries(ISSUE_SCALAR_TYPES).every(
    ([field, expectedType]) => typeof item[field] === expectedType,
  );
  const stateIsValid = item.state === "open" || item.state === "closed";
  const bodyIsValid = typeof item.body === "string" || item.body === null;
  return typedScalarsValid && stateIsValid && bodyIsValid;
}

function isApiIssueLike(value: unknown): value is ApiIssueLike {
  if (value === null || typeof value !== "object") {
    return false;
  }

  const item = value as Record<string, unknown>;
  if (!hasIssueScalarFields(item) || !isIssueUserLike(item.user)) {
    return false;
  }

  if (!Array.isArray(item.labels)) {
    return false;
  }

  return item.labels.every(isIssueLabelLike);
}

function normalizedRepoTestId(fullName: string): string {
  return fullName.replace(/\//g, "-");
}

async function openPullRequestPanel(page: Page, pr: OpenPRSelection): Promise<void> {
  const normalizedRepo = normalizedRepoTestId(pr.fullName);
  const repoRow = page.getByTestId(`sidebar-repo-${normalizedRepo}`);
  if (!(await page.getByTestId("sidebar-all-repos-header").isVisible())) {
    await page.getByTitle("Explorer (Repos & Projects)").click();
  }
  await expect(repoRow).toBeVisible();

  const prSubfolderRow = page.getByTestId(`sidebar-subfolder-${normalizedRepo}-prs`);
  if (!(await prSubfolderRow.isVisible())) {
    await repoRow.click({ position: { x: 8, y: 8 } });
  }
  await prSubfolderRow.scrollIntoViewIfNeeded();
  await expect(prSubfolderRow).toBeVisible();

  const prRow = page.getByTestId(`sidebar-pr-${normalizedRepo}-${pr.number}`);
  if (!(await prRow.isVisible())) {
    await prSubfolderRow.click();
  }
  await expect(prRow).toBeVisible({ timeout: 45_000 });
  await prRow.click();
}

function itemSelectionFrom(
  repo: Repo,
  item: Pick<ApiIssueLike, "number" | "title">,
): OpenItemSelection {
  const [owner, name] = repo.full_name.split("/");
  return {
    owner,
    name,
    fullName: repo.full_name,
    number: item.number,
    title: item.title,
  };
}

async function findLabeledOrUnlabeledItem(
  request: APIRequestContext,
  reposPayload: ReposResponse,
  kind: "issues" | "prs",
): Promise<{ labeled: LabeledItemSelection } | { unlabeled: OpenItemSelection | null }> {
  const schema = kind === "issues" ? IssueSchema : PullRequestSchema;
  for (const repo of reposPayload.repos) {
    const response = await request.get(`/api/github/repos/${repo.full_name}/${kind}`);
    if (!response.ok()) {
      continue;
    }
    const payload: unknown = await response.json();
    if (!Array.isArray(payload)) {
      continue;
    }
    const items = payload.flatMap((candidate: unknown) => {
      const parsed = schema.safeParse(candidate);
      return parsed.success ? [parsed.data] : [];
    });
    const labeledItem = items.find((candidate) => candidate.labels.length > 0);
    if (labeledItem) {
      return {
        labeled: {
          ...itemSelectionFrom(repo, labeledItem),
          label: labeledItem.labels[0].name,
          cleanup: { kind: "none" },
        },
      };
    }
    if (items.length > 0) {
      return { unlabeled: itemSelectionFrom(repo, items[0]) };
    }
  }
  return { unlabeled: null };
}

async function discoverLabeledIssue(request: APIRequestContext): Promise<LabeledItemSelection> {
  const reposPayload = (await (await request.get("/api/github/repos")).json()) as ReposResponse;
  const found = await findLabeledOrUnlabeledItem(request, reposPayload, "issues");
  if ("labeled" in found) {
    return found.labeled;
  }
  if (found.unlabeled) {
    const label = await createAndApplyTemporaryLabel(request, found.unlabeled);
    return { ...found.unlabeled, label, cleanup: { kind: "temporary-label" } };
  }
  throw new Error("No live issue fixture was available for label-filter proof.");
}

async function discoverLabeledPullRequest(
  request: APIRequestContext,
): Promise<LabeledItemSelection> {
  const reposPayload = (await (await request.get("/api/github/repos")).json()) as ReposResponse;
  const found = await findLabeledOrUnlabeledItem(request, reposPayload, "prs");
  if ("labeled" in found) {
    return found.labeled;
  }
  if (found.unlabeled) {
    const label = await createAndApplyTemporaryLabel(request, found.unlabeled);
    return { ...found.unlabeled, label, cleanup: { kind: "temporary-label" } };
  }

  const repoForTemporaryPullRequest = reposPayload.repos[0];
  if (repoForTemporaryPullRequest === undefined) {
    throw new Error(
      "At least one live repository is required to create a temporary PR label-filter fixture.",
    );
  }
  const temporaryPullRequest = await createTemporaryPullRequest(
    request,
    repoForTemporaryPullRequest,
  );
  const label = await createAndApplyTemporaryLabel(request, temporaryPullRequest);
  return {
    ...temporaryPullRequest,
    label,
    cleanup: {
      kind: "temporary-pr-and-label",
      branchName: temporaryPullRequest.branchName,
    },
  };
}

async function createAndApplyTemporaryLabel(
  request: APIRequestContext,
  item: OpenItemSelection,
): Promise<string> {
  const label = normalizeProjectTopicName(`e2e-label-${Date.now()}`);
  const labelResponse = await request.post(
    `https://api.github.com/repos/${item.owner}/${item.name}/labels`,
    {
      headers: githubApiHeaders(),
      data: {
        name: label,
        color: "ededed",
        description: "Temporary e2e label-filter proof",
      },
    },
  );
  if (!labelResponse.ok()) {
    throw new Error(
      `Unable to create temporary label ${label} on ${item.fullName}: HTTP ${labelResponse.status()}`,
    );
  }

  const issueLabelResponse = await request.post(
    `https://api.github.com/repos/${item.owner}/${item.name}/issues/${item.number}/labels`,
    {
      headers: githubApiHeaders(),
      data: { labels: [label] },
    },
  );
  if (!issueLabelResponse.ok()) {
    throw new Error(
      `Unable to apply temporary label ${label} to ${item.fullName}#${item.number}: HTTP ${issueLabelResponse.status()}`,
    );
  }

  return label;
}

async function createTemporaryPullRequest(
  request: APIRequestContext,
  repo: Repo,
): Promise<TemporaryPullRequestSelection> {
  const [owner, name] = repo.full_name.split("/");
  const headers = githubApiHeaders();
  const repoResponse = await request.get(`https://api.github.com/repos/${owner}/${name}`, {
    headers,
  });
  assertResponseOk(
    repoResponse,
    `Unable to read repository ${repo.full_name} for temporary PR setup`,
  );
  const repoDetails = (await repoResponse.json()) as GitHubRepoDetails;
  assert(
    typeof repoDetails.default_branch === "string" && repoDetails.default_branch.length > 0,
    `${repo.full_name} must expose a default branch.`,
  );

  const branchName = normalizeProjectTopicName(`e2e-label-pr-${Date.now()}`);
  const encodedBaseBranch = repoDetails.default_branch.split("/").map(encodeURIComponent).join("/");
  const baseRefResponse = await request.get(
    `https://api.github.com/repos/${owner}/${name}/git/ref/heads/${encodedBaseBranch}`,
    { headers },
  );
  assertResponseOk(
    baseRefResponse,
    `Unable to read base branch ${repoDetails.default_branch} for ${repo.full_name}`,
  );
  const baseRef = (await baseRefResponse.json()) as GitHubRefResponse;
  assert(
    typeof baseRef.object?.sha === "string" && baseRef.object.sha.length > 0,
    `${repo.full_name} base ref must expose an object SHA.`,
  );

  const createRefResponse = await request.post(
    `https://api.github.com/repos/${owner}/${name}/git/refs`,
    {
      headers,
      data: {
        ref: `refs/heads/${branchName}`,
        sha: baseRef.object.sha,
      },
    },
  );
  assertResponseOk(
    createRefResponse,
    `Unable to create temporary branch ${branchName} on ${repo.full_name}`,
  );

  const filePath = `.github-dashboard-e2e-${branchName}.md`;
  const contentResponse = await request.put(
    `https://api.github.com/repos/${owner}/${name}/contents/${filePath}`,
    {
      headers,
      data: {
        message: `Create ${branchName}`,
        content: Buffer.from(
          `Temporary PR fixture for dashboard label filtering: ${branchName}\n`,
        ).toString("base64"),
        branch: branchName,
      },
    },
  );
  assertResponseOk(
    contentResponse,
    `Unable to create temporary PR file on ${branchName} in ${repo.full_name}`,
  );

  const title = `Dashboard label filter fixture ${branchName}`;
  const pullResponse = await request.post(`https://api.github.com/repos/${owner}/${name}/pulls`, {
    headers,
    data: {
      title,
      head: branchName,
      base: repoDetails.default_branch,
      body: "Temporary PR fixture for dashboard label filtering.",
    },
  });
  assertResponseOk(
    pullResponse,
    `Unable to create temporary PR from ${branchName} in ${repo.full_name}`,
  );
  const pullRequest = (await pullResponse.json()) as GitHubPullRequestResponse;
  assert(
    Number.isInteger(pullRequest.number),
    `${repo.full_name} temporary PR response must expose a number.`,
  );

  return {
    owner,
    name,
    fullName: repo.full_name,
    number: pullRequest.number,
    title: pullRequest.title,
    branchName,
  };
}

async function removeTemporaryLabel(
  request: APIRequestContext,
  item: LabeledItemSelection,
): Promise<void> {
  if (item.cleanup.kind === "none") {
    return;
  }

  const headers = githubApiHeaders();
  const encodedLabel = encodeURIComponent(item.label);
  const issueLabelResponse = await request.delete(
    `https://api.github.com/repos/${item.owner}/${item.name}/issues/${item.number}/labels/${encodedLabel}`,
    { headers },
  );
  if (!issueLabelResponse.ok()) {
    throw new Error(
      `Unable to remove temporary label ${item.label} from ${item.fullName}#${item.number}: HTTP ${issueLabelResponse.status()}`,
    );
  }

  const repoLabelResponse = await request.delete(
    `https://api.github.com/repos/${item.owner}/${item.name}/labels/${encodedLabel}`,
    { headers },
  );
  if (!repoLabelResponse.ok()) {
    throw new Error(
      `Unable to delete temporary label ${item.label} from ${item.fullName}: HTTP ${repoLabelResponse.status()}`,
    );
  }

  if (item.cleanup.kind === "temporary-pr-and-label") {
    const closePrResponse = await request.patch(
      `https://api.github.com/repos/${item.owner}/${item.name}/pulls/${item.number}`,
      {
        headers,
        data: { state: "closed" },
      },
    );
    if (!closePrResponse.ok()) {
      throw new Error(
        `Unable to close temporary PR ${item.fullName}#${item.number}: HTTP ${closePrResponse.status()}`,
      );
    }

    const encodedBranchName = item.cleanup.branchName.split("/").map(encodeURIComponent).join("/");
    const deleteBranchResponse = await request.delete(
      `https://api.github.com/repos/${item.owner}/${item.name}/git/refs/heads/${encodedBranchName}`,
      {
        headers,
      },
    );
    if (!deleteBranchResponse.ok()) {
      throw new Error(
        `Unable to delete temporary branch ${item.cleanup.branchName} from ${item.fullName}: HTTP ${deleteBranchResponse.status()}`,
      );
    }
  }
}

async function addTopicToRepo(
  request: APIRequestContext,
  repo: Repo,
  topic: string,
): Promise<void> {
  const [owner, name] = repo.full_name.split("/");
  const topics = [...new Set([...repo.topics, topic])].sort((left, right) =>
    left.localeCompare(right),
  );
  const response = await request.put(`/api/github/repos/${owner}/${name}/topics`, {
    data: { topics },
  });
  if (!response.ok()) {
    throw new Error(`Unable to add topic ${topic} to ${repo.full_name}: HTTP ${response.status()}`);
  }
}

async function openSidebarAssignmentDialog(page: Page, repoFullName: string): Promise<Locator> {
  await page
    .getByTestId(`sidebar-repo-${normalizedRepoTestId(repoFullName)}`)
    .click({ button: "right" });
  const manageProjects = page.getByRole("menuitem", {
    name: "Manage Projects",
  });
  await expect(manageProjects).toBeVisible({ timeout: 5_000 });
  await manageProjects.click();
  const dialog = page.getByTestId("project-assignment-dialog");
  await expect(dialog).toBeVisible();
  return dialog;
}

async function createProjectFromAssignmentDialog(
  page: Page,
  repoFullName: string,
  projectName: string,
): Promise<void> {
  const dialog = await openSidebarAssignmentDialog(page, repoFullName);
  await dialog.getByTestId("project-assignment-create-input").fill(projectName);
  await dialog.getByTestId("project-assignment-create-button").click();
}

async function assertVisibleRowsCarryLabel(
  rows: Locator,
  labelTestId: string,
  labelName: string,
): Promise<void> {
  await expect
    .poll(
      async () => {
        return rows.filter({ visible: true }).evaluateAll(
          (elements, args) => {
            if (elements.length === 0) {
              return -1;
            }
            return elements.filter((row) => {
              return !Array.from(row.querySelectorAll(`[data-testid="${args.labelTestId}"]`)).some(
                (label) => {
                  const bounds = label.getBoundingClientRect();
                  return (
                    label.textContent?.trim() === args.labelName &&
                    getComputedStyle(label).visibility === "visible" &&
                    bounds.width > 0 &&
                    bounds.height > 0
                  );
                },
              );
            }).length;
          },
          { labelTestId, labelName },
        );
      },
      {
        message: `Every visible row must contain the exact label ${labelName}`,
      },
    )
    .toBe(0);
}

async function cachedIssueCandidate(page: Page, repo: Repo): Promise<CachedInboxItem | null> {
  const [owner, name] = repo.full_name.split("/");
  const issuesPayload = (await (
    await page.request.get(`/api/github/repos/${owner}/${name}/issues`)
  ).json()) as ApiIssueLike[] | { error: string };
  if (
    Array.isArray(issuesPayload) &&
    issuesPayload.length > 0 &&
    isApiIssueLike(issuesPayload[0])
  ) {
    const issue = issuesPayload[0];
    return {
      number: issue.number,
      title: issue.title,
      state: issue.state,
      created_at: issue.created_at,
      updated_at: issue.updated_at,
      user: {
        login: issue.user.login,
        avatar_url: issue.user.avatar_url,
      },
      repoName: name,
      repoFullName: repo.full_name,
      body: IssueSchema.parse(issue).body,
      compositeId: `issue-${repo.full_name}-${issue.number}`,
      comments: issue.comments,
      labels: issue.labels.map((label) => ({
        name: label.name,
        color: label.color,
      })),
      type: "issue",
    };
  }

  return null;
}

async function cachedPRCandidate(page: Page, repo: Repo): Promise<CachedInboxItem | null> {
  const [owner, name] = repo.full_name.split("/");
  const prsPayload = (await (
    await page.request.get(`/api/github/repos/${owner}/${name}/prs`)
  ).json()) as ApiPullRequest[] | { error: string };
  const parsedPr = PullRequestSchema.safeParse(
    Array.isArray(prsPayload) ? prsPayload[0] : undefined,
  );
  if (parsedPr.success) {
    const pr = parsedPr.data;
    return {
      number: pr.number,
      title: pr.title,
      state: pr.state,
      created_at: pr.created_at,
      updated_at: pr.updated_at,
      user: {
        login: pr.user.login,
        avatar_url: pr.user.avatar_url,
      },
      repoName: name,
      repoFullName: repo.full_name,
      body: pr.body,
      comments: typeof pr.comments === "number" ? pr.comments : undefined,
      labels: pr.labels.map((label) => ({
        name: label.name,
        color: label.color,
      })),
      type: "pr",
      compositeId: `pr-${repo.full_name}-${pr.number}`,
    };
  }
  return null;
}

async function findLiveCacheCandidate(page: Page, repos: Repo[]): Promise<CachedInboxItem> {
  for (const repo of repos) {
    const issue = await cachedIssueCandidate(page, repo);
    if (issue !== null) {
      return issue;
    }
    const pr = await cachedPRCandidate(page, repo);
    if (pr !== null) {
      return pr;
    }
  }
  throw new Error("No live open issue or PR found to build a deterministic inbox cache fixture.");
}

test("reopened Inbox renders cached items while live refresh is active", async ({ page }) => {
  const config = await page.request.get("/api/github/config");
  const payload = ConfigResponseSchema.parse(await config.json());
  if (payload.user === null || payload.user.login.length === 0) {
    throw new Error("GitHub user context was not available while building cache assertions.");
  }

  const reposPayload = (await (
    await page.request.get("/api/github/repos")
  ).json()) as ReposResponse;
  const signature = reposPayload.repos
    .map((repo) => `${repo.full_name}:${repo.latest_commit_at}`)
    .sort()
    .join("|");

  const cacheCandidate = await findLiveCacheCandidate(page, reposPayload.repos);

  const cacheKey = `github_dashboard_inbox_cache:${payload.user.login}`;
  const seededCache = {
    repoSignature: signature,
    cachedAt: new Date().toISOString(),
    items: [cacheCandidate],
  };
  await page.addInitScript(
    ({ key, cache }) => {
      localStorage.setItem(key, JSON.stringify(cache));
    },
    { key: cacheKey, cache: seededCache },
  );

  let delayedLiveRefreshCalls = 0;
  let releaseRefresh: () => void = () => {};
  const refreshGate = new Promise<void>((resolve) => {
    releaseRefresh = resolve;
  });

  await page.route(/\/api\/github\/repos\/[^/]+\/[^/]+\/(issues|prs)$/, async (route) => {
    delayedLiveRefreshCalls += 1;
    await refreshGate;
    await route.continue();
  });

  await page.goto("/", { waitUntil: "domcontentloaded" });

  try {
    await expect(page.getByText(/Updating cached Inbox/)).toBeVisible();
    await expect(page.getByText(/Cached .* ago/)).toBeVisible();
    await expect(page.getByText(cacheCandidate.title).first()).toBeVisible();
    await expect.poll(() => delayedLiveRefreshCalls).toBe(Math.min(4, reposPayload.repos.length));
  } finally {
    releaseRefresh();
  }
  await expect.poll(() => delayedLiveRefreshCalls).toBeGreaterThan(0);
});

test("real PR detail layout can be resized without obscuring security sidebar", async ({
  page,
  request,
}) => {
  await page.goto("/", { waitUntil: "domcontentloaded" });
  const selectedPR = await discoverOpenPullRequest(request, true);
  if (!selectedPR) {
    throw new Error("No live open pull request with available detail telemetry for layout proof.");
  }

  await openPullRequestPanel(page, selectedPR);

  const leftPanel = page.getByTestId("pr-detail-main-panel");
  const rightPanel = page.getByTestId("pr-detail-sidebar");
  const handle = page.locator(".cursor-col-resize").first();
  await expect(page.getByText(`Pull Request #${selectedPR.number}`)).toBeVisible();
  await expect(leftPanel).toBeVisible();
  await expect(rightPanel).toBeVisible();
  await expect(handle).toBeVisible();

  const leftBoxBefore = await leftPanel.boundingBox();
  const rightBoxBefore = await rightPanel.boundingBox();
  if (!leftBoxBefore || !rightBoxBefore) {
    throw new Error("Unable to measure PR detail panel dimensions.");
  }
  expect(leftBoxBefore.x + leftBoxBefore.width).toBeLessThanOrEqual(rightBoxBefore.x + 1);

  const handleBox = await handle.boundingBox();
  if (!handleBox) {
    throw new Error("Resize handle test target was not visible.");
  }

  await page.mouse.move(handleBox.x + handleBox.width / 2, handleBox.y + handleBox.height / 2);
  await page.mouse.down();
  await page.mouse.move(handleBox.x - 150, handleBox.y + handleBox.height / 2, {
    steps: 12,
  });
  await page.mouse.up();

  const rightBoxAfter = await rightPanel.boundingBox();
  const leftBoxAfter = await leftPanel.boundingBox();
  if (!rightBoxAfter || !leftBoxAfter) {
    throw new Error("Unable to measure PR detail panel dimensions after resize.");
  }
  expect(rightBoxAfter.width).toBeGreaterThan(rightBoxBefore.width);
  expect(rightBoxAfter.width).toBeGreaterThan(0);
  expect(leftBoxAfter.x + leftBoxAfter.width).toBeLessThanOrEqual(rightBoxAfter.x + 1);

  await expect(rightPanel.getByText("Security Alerts", { exact: true })).toBeVisible();
  await expect(rightPanel.getByText(/CI Check suites/i)).toBeVisible();
  await expect(
    rightPanel
      .getByText(/No GitHub security alerts reported|\d+ security alerts|Not enabled/)
      .first(),
  ).toBeVisible();
});

function recordApiTelemetryWitnesses(remaining: Set<string>, truth: LivePrTruth): void {
  if (truth.kind === "unavailable") {
    remaining.delete("unavailable");
    return;
  }
  for (const state of Object.values({
    dependabot: truth.alerts.dependabot,
    codeScanning: truth.alerts.codeScanning,
    secretScanning: truth.alerts.secretScanning,
  })) {
    if (!state.configured) {
      remaining.delete("disabled");
    } else if (state.open === 0) {
      remaining.delete("zero");
    } else {
      remaining.delete("positive");
      if (state.open > 100) {
        remaining.delete("multipage");
      }
    }
  }
  remaining.delete(truth.state);
  if (truth.runs.some((run) => run.conclusion === "success")) {
    remaining.delete("completed-success");
  }
}

test("PR details endpoint agrees with live disabled, readable, unavailable and check suite telemetry", async ({
  request,
}) => {
  const remaining = new Set([
    "disabled",
    "zero",
    "positive",
    "unavailable",
    "pending",
    "failure",
    "completed-success",
    "multipage",
  ]);
  for await (const selection of liveOpenPullRequests(request)) {
    recordApiTelemetryWitnesses(remaining, await provePrTelemetry(request, selection));
    if (remaining.size === 0) {
      break;
    }
  }
  expect([...remaining], "Live GitHub truth must supply every required telemetry witness").toEqual(
    [],
  );
});

async function assertLiveSecurityPresentation(
  sidebar: Locator,
  alerts: Extract<LivePrTruth, { kind: "available" }>["alerts"],
) {
  for (const [label, state] of [
    ["Dependabot alerts", alerts.dependabot],
    ["Code scanning alerts", alerts.codeScanning],
    ["Secret scanning alerts", alerts.secretScanning],
  ] as const) {
    const row = sidebar.locator("li").filter({ hasText: label });
    await expect(
      row.getByText(state.configured ? String(state.open) : "Not enabled", {
        exact: true,
      }),
    ).toBeVisible();
  }
  const allEnabled =
    alerts.dependabot.configured &&
    alerts.codeScanning.configured &&
    alerts.secretScanning.configured;
  if (alerts.totalOpen > 0) {
    await expect(
      sidebar.getByText(`${alerts.totalOpen} security alerts`, { exact: true }),
    ).toBeVisible();
  } else if (allEnabled) {
    await expect(sidebar.getByText("No GitHub security alerts reported.")).toBeVisible();
  } else {
    await expect(
      sidebar.getByText(
        "Security scanning is not fully enabled. No open alerts reported by enabled scanners.",
      ),
    ).toBeVisible();
  }
}

async function assertLiveTelemetryPresentation(
  page: Page,
  selection: OpenPRSelection,
  truth: LivePrTruth,
) {
  await openPullRequestPanel(page, selection);
  await expect(page.getByRole("link", { name: "Open in GitHub" })).toHaveAttribute(
    "href",
    `https://github.com/${selection.fullName}/pull/${selection.number}`,
  );
  if (truth.kind === "unavailable") {
    await expect(page.getByText("CI Status: UNAVAILABLE", { exact: true })).toBeVisible();
    await expect(page.getByText(/PR details endpoint failed with 502/)).toBeVisible();
    await expect(page.getByText("No GitHub security alerts reported.")).toHaveCount(0);
    await expect(page.getByText("Not enabled", { exact: true })).toHaveCount(0);
    return;
  }
  await expect(
    page.getByText(`CI Status: ${truth.state.toUpperCase()}`, { exact: true }),
  ).toBeVisible();
  const sidebar = page.getByTestId("pr-detail-sidebar");
  await expect(
    sidebar.getByText(`CI Check suites (${truth.runs.length})`, {
      exact: true,
    }),
  ).toBeVisible();
  await assertLiveSecurityPresentation(sidebar, truth.alerts);
  for (const [index, run] of truth.runs.entries()) {
    const suiteName = run.name === null ? "Unattributed check suite" : run.name;
    const suiteOutcome = run.conclusion === null ? run.status : run.conclusion;
    if (run.conclusion !== null && !["success", "neutral", "skipped"].includes(run.conclusion)) {
      const suiteRow = sidebar
        .getByText(suiteOutcome, { exact: true })
        .locator("..")
        .filter({ hasText: suiteName })
        .first();
      await expect(suiteRow.getByRole("img", { name: "Failed check suite" })).toBeVisible();
      await suiteRow.scrollIntoViewIfNeeded();
      await suiteRow.screenshot({
        path: test
          .info()
          .outputPath(
            `${selection.fullName.replace("/", "-")}-${selection.number}-${index}-failed-suite.png`,
          ),
      });
    }
    await expect(
      sidebar
        .getByText(run.name === null ? "Unattributed check suite" : run.name, {
          exact: true,
        })
        .first(),
    ).toBeVisible();
    await expect(
      sidebar
        .getByText(run.conclusion === null ? run.status : run.conclusion, {
          exact: true,
        })
        .first(),
    ).toBeVisible();
  }
}

test("PR detail renders independent live security and CI states", async ({ page, request }) => {
  await page.goto("/", { waitUntil: "domcontentloaded" });
  const remaining = new Set(["disabled", "configured-zero", "unavailable", "pending", "failure"]);
  for await (const selection of liveOpenPullRequests(request)) {
    const truth = await provePrTelemetry(request, selection);
    const before = remaining.size;
    if (truth.kind === "unavailable") {
      remaining.delete("unavailable");
    } else {
      const scanners = [
        truth.alerts.dependabot,
        truth.alerts.codeScanning,
        truth.alerts.secretScanning,
      ];
      if (scanners.some((state) => !state.configured)) {
        remaining.delete("disabled");
      }
      if (scanners.every((state) => state.configured && state.open === 0)) {
        remaining.delete("configured-zero");
      }
      remaining.delete(truth.state);
    }
    if (remaining.size < before) {
      await assertLiveTelemetryPresentation(page, selection, truth);
      await page.screenshot({
        path: test
          .info()
          .outputPath(`${selection.fullName.replace("/", "-")}-${selection.number}-telemetry.png`),
      });
    }
    if (remaining.size === 0) {
      break;
    }
  }
  expect([...remaining], "Live GitHub must supply all required UI telemetry witnesses").toEqual([]);
});

test("issue and PR detail views load summary from single-item endpoints", async ({
  page,
  request,
}) => {
  const selectedIssue = await discoverOpenIssue(request);
  if (!selectedIssue) {
    throw new Error("No open issue fixture found for single-item issue loading e2e proof.");
  }

  const selectedPR = await discoverOpenPullRequest(request);
  if (!selectedPR) {
    throw new Error("No open pull request fixture found for single-item PR loading e2e proof.");
  }

  const calls = {
    issueList: 0,
    issueSingle: 0,
    issueComments: 0,
    prList: 0,
    prSingle: 0,
  };

  await page.route(/\/api\/github\/repos\/[^/]+\/[^/]+\/(issues|prs).*/, async (route) => {
    const pathname = new URL(route.request().url()).pathname;
    const counter = classifyApiCallPath(pathname);
    if (counter) {
      calls[counter] += 1;
    }
    await route.continue();
  });

  await page.goto("/", { waitUntil: "domcontentloaded" });
  await page.getByRole("button", { name: /^Repos \d+/ }).click();

  const issueRepo = selectedIssue.fullName.replace(/\//g, "-");
  const issueRepoRow = page.getByTestId(`sidebar-repo-${issueRepo}`);
  await expect(issueRepoRow).toBeVisible();
  await issueRepoRow.click({ position: { x: 8, y: 8 } });

  await page.getByTestId(`sidebar-subfolder-${issueRepo}-issues`).click();
  calls.issueList = 0;
  calls.issueSingle = 0;
  calls.issueComments = 0;
  calls.prList = 0;
  calls.prSingle = 0;

  const issueRow = page.getByTestId(`sidebar-issue-${issueRepo}-${selectedIssue.number}`);
  await expect(issueRow).toBeVisible();
  await issueRow.first().click();

  await expect(page.getByText(`Issue #${selectedIssue.number}`)).toBeVisible();
  expect(calls.issueSingle).toBeGreaterThan(0);
  expect(calls.issueList).toBe(0);

  const prRepo = selectedPR.fullName.replace(/\//g, "-");
  const prRepoRow = page.getByTestId(`sidebar-repo-${prRepo}`);
  const prSubfolder = page.getByTestId(`sidebar-subfolder-${prRepo}-prs`);
  if (!(await prSubfolder.isVisible())) {
    await prRepoRow.click({ position: { x: 8, y: 8 } });
  }
  await expect(prSubfolder).toBeVisible();
  await prSubfolder.click();

  calls.issueList = 0;
  calls.issueSingle = 0;
  calls.issueComments = 0;
  calls.prList = 0;
  calls.prSingle = 0;

  const prRow = page.getByTestId(`sidebar-pr-${prRepo}-${selectedPR.number}`);
  await expect(prRow).toBeVisible();
  await prRow.first().click();

  await expect(page.getByText(`Pull Request #${selectedPR.number}`)).toBeVisible();
  expect(calls.prSingle).toBeGreaterThan(0);
  expect(calls.prList).toBe(0);
});

test("single-item endpoints fail loudly when resource shape or id is wrong", async ({
  request,
}) => {
  const selectedIssue = await discoverOpenIssue(request);
  if (!selectedIssue) {
    throw new Error("No open issue fixture found for single-item negative-path e2e proof.");
  }

  const selectedPR = await discoverOpenPullRequest(request);
  if (!selectedPR) {
    throw new Error("No open pull request fixture found for single-item negative-path e2e proof.");
  }

  const issueShapeRes = await request.get(
    `/api/github/repos/${selectedPR.owner}/${selectedPR.name}/issues/${selectedPR.number}`,
  );
  expect(issueShapeRes.status()).toBe(400);

  const missingIssueRes = await request.get(
    `/api/github/repos/${selectedIssue.owner}/${selectedIssue.name}/issues/0`,
  );
  expect(missingIssueRes.ok()).toBeFalsy();

  const missingPrRes = await request.get(
    `/api/github/repos/${selectedIssue.owner}/${selectedIssue.name}/prs/0`,
  );
  expect(missingPrRes.ok()).toBeFalsy();
});

test("issue detail panel surfaces a distinguishable error when the single-item load fails", async ({
  page,
  request,
}) => {
  const selectedIssue = await discoverOpenIssue(request);
  if (!selectedIssue) {
    throw new Error("No open issue fixture found for issue-detail failure-surfacing e2e proof.");
  }

  await page.route(/\/api\/github\/repos\/[^/]+\/[^/]+\/issues\/\d+$/, async (route) => {
    await route.abort("failed");
  });

  await page.goto("/", { waitUntil: "domcontentloaded" });
  await page.getByRole("button", { name: /^Repos \d+/ }).click();

  const issueRepo = selectedIssue.fullName.replace(/\//g, "-");
  const issueRepoRow = page.getByTestId(`sidebar-repo-${issueRepo}`);
  await expect(issueRepoRow).toBeVisible();
  await issueRepoRow.click({ position: { x: 8, y: 8 } });

  await page.getByTestId(`sidebar-subfolder-${issueRepo}-issues`).click();

  const issueRow = page.getByTestId(`sidebar-issue-${issueRepo}-${selectedIssue.number}`);
  await expect(issueRow).toBeVisible();
  await issueRow.first().click();

  const failureNotice = page.getByText(`Failed to load issue #${selectedIssue.number}`);
  await expect(failureNotice).toBeVisible();
  await expect(failureNotice).toHaveCSS("color", "oklch(0.704 0.191 22.216)");
});

test("PR detail panel surfaces a distinguishable error when the single-item load fails", async ({
  page,
  request,
}) => {
  const selectedPR = await discoverOpenPullRequest(request);
  if (!selectedPR) {
    throw new Error(
      "No open pull request fixture found for PR-detail failure-surfacing e2e proof.",
    );
  }

  await page.route(/\/api\/github\/repos\/[^/]+\/[^/]+\/prs\/\d+$/, async (route) => {
    await route.abort("failed");
  });

  await page.goto("/", { waitUntil: "domcontentloaded" });
  await openPullRequestPanel(page, selectedPR);

  const failureNotice = page.getByText(`Failed to load pull request #${selectedPR.number}`);
  await expect(failureNotice).toBeVisible();
  await expect(failureNotice).toHaveCSS("color", "oklch(0.704 0.191 22.216)");
});

async function ownedDashboardRepo(request: APIRequestContext): Promise<Repo> {
  const config = await request.get("/api/github/config");
  assertResponseOk(config, "Live GitHub config");
  const data = ConfigResponseSchema.parse(await config.json());
  assert(data.user, "Live GitHub account is required");
  const repos = await request.get("/api/github/repos");
  assertResponseOk(repos, "Live GitHub repository index");
  const repo = ((await repos.json()) as ReposResponse).repos.find(
    (candidate) => candidate.full_name === `${data.user?.login}/github-dashboard`,
  );
  assert(repo, "The owner-controlled dashboard repository must be indexed");
  return repo;
}

test("live missing repository branch lookup exposes a typed GraphQL rejection", async ({
  request,
}) => {
  const config = await request.get("/api/github/config");
  assertResponseOk(config, "Live GitHub config");
  const data = ConfigResponseSchema.parse(await config.json());
  assert(data.user, "Live GitHub account is required");
  const owner = data.user.login;
  const name = `dashboard-missing-${randomUUID()}`;
  const truth = await request.post("https://api.github.com/graphql", {
    headers: githubApiHeaders(),
    data: {
      query: "query($owner:String!,$name:String!){repository(owner:$owner,name:$name){id}}",
      variables: { owner, name },
    },
  });
  assertResponseOk(truth, "Independent live GraphQL response");
  const upstream = z
    .object({ errors: z.array(z.object({ type: z.string() })) })
    .parse(await truth.json());
  expect(upstream.errors.map((error) => error.type)).toContain("NOT_FOUND");
  const response = await request.get(`/api/github/repos/${owner}/${name}/branches`);
  expect(response.status()).toBe(500);
  expect(await response.json()).toMatchObject({ code: "github_graphql_error", reason: "graphql" });
});

async function listLiveItemNumbers(
  request: APIRequestContext,
  fullName: string,
  kind: "issues" | "prs",
) {
  const response = await request.get(
    `https://api.github.com/repos/${fullName}/${kind === "prs" ? "pulls" : "issues"}?state=open&per_page=50`,
    { headers: githubApiHeaders() },
  );
  assertResponseOk(response, `Independent GitHub ${kind} list for ${fullName}`);
  const items = (await response.json()) as {
    number: number;
    pull_request?: unknown;
  }[];
  return {
    numbers: items
      .filter((item) => kind === "prs" || item.pull_request === undefined)
      .map((item) => item.number),
    etag: response.headers().etag,
    url: response.url(),
  };
}

test("live synchronization and list routes share the conditional cache and advance successful sync time", async ({
  request,
}) => {
  const repo = await ownedDashboardRepo(request);
  const root = `/api/github/repos/${repo.full_name}`;
  const before = await request.post(`${root}/sync`);
  assertResponseOk(before, "First live repository synchronization");
  const first = (await before.json()) as {
    success: boolean;
    lastSynced: string;
  };
  expect(first.success).toBe(true);
  for (const kind of ["issues", "prs"] as const) {
    const truth = await listLiveItemNumbers(request, repo.full_name, kind);
    const list = await request.get(`${root}/${kind}`);
    assertResponseOk(list, `Live dashboard ${kind} list`);
    expect(((await list.json()) as { number: number }[]).map((item) => item.number)).toEqual(
      truth.numbers,
    );
    assert(truth.etag, `GitHub ${kind} list must supply an ETag for the conditional witness`);
    const conditional = await request.get(truth.url, {
      headers: { ...githubApiHeaders(), "If-None-Match": truth.etag },
    });
    expect(conditional.status(), `Unchanged live GitHub ${kind} conditional response`).toBe(304);
  }
  const after = await request.post(`${root}/sync`);
  assertResponseOk(after, "Second live repository synchronization");
  const second = (await after.json()) as {
    success: boolean;
    lastSynced: string;
  };
  expect(second.success).toBe(true);
  expect(Date.parse(second.lastSynced)).toBeGreaterThan(Date.parse(first.lastSynced));
  const logs = await request.get("/api/github/sync-logs");
  assertResponseOk(logs, "Live synchronization logs");
  const entries = (await logs.json()) as {
    repo: string;
    type: string;
    message: string;
  }[];
  expect(
    entries
      .filter((entry) => entry.repo === repo.full_name && entry.type === "304_HIT")
      .map((entry) => entry.message),
  ).toEqual(
    expect.arrayContaining([
      expect.stringContaining("Issues"),
      expect.stringContaining("Pull requests"),
    ]),
  );
  const missing = `${repo.full_name.split("/")[0]}/dashboard-missing-${randomUUID()}`;
  const failed = await request.post(`/api/github/repos/${missing}/sync`);
  expect(failed.status()).toBe(404);
  expect(await failed.json()).not.toHaveProperty("success");
  expect(await failed.json()).not.toHaveProperty("lastSynced");
  const index = await request.get("/api/github/repos");
  assertResponseOk(index, "Repository index after failed sync");
  expect(((await index.json()) as ReposResponse).syncTimestamps[missing]).toBeUndefined();
  const missingBranches = await request.get(`/api/github/repos/${missing}/branches`);
  expect(missingBranches.status()).toBe(500);
  expect(await missingBranches.json()).toMatchObject({
    code: "github_graphql_error",
    reason: "graphql",
  });
});

interface ThreadTruth {
  id: string;
  isResolved: boolean;
  isOutdated: boolean;
  path: string;
  line: number | null;
  startLine: number | null;
}

async function liveReviewThreads(request: APIRequestContext, selection: OpenPRSelection) {
  const response = await request.post("https://api.github.com/graphql", {
    headers: githubApiHeaders(),
    data: {
      query: `query($owner:String!,$name:String!,$number:Int!){repository(owner:$owner,name:$name){pullRequest(number:$number){reviewThreads(first:100){totalCount nodes{id isResolved isOutdated path line startLine}}}}}`,
      variables: {
        owner: selection.owner,
        name: selection.name,
        number: selection.number,
      },
    },
  });
  assertResponseOk(response, "Independent live GitHub review threads");
  const body = (await response.json()) as {
    errors?: unknown[];
    data?: {
      repository: {
        pullRequest: {
          reviewThreads: { totalCount: number; nodes: ThreadTruth[] };
        };
      };
    };
  };
  expect(body.errors).toBeUndefined();
  const truth = body.data?.repository.pullRequest.reviewThreads;
  assert(truth, "GitHub must expose review threads");
  expect(truth.nodes.length).toBe(truth.totalCount);
  return truth.nodes
    .filter((thread) => !thread.isResolved)
    .map(({ isResolved: _resolved, ...thread }) => thread);
}

async function compareLiveReviewThreads(request: APIRequestContext, selection: OpenPRSelection) {
  const threads = await liveReviewThreads(request, selection);
  const response = await request.get(
    `/api/github/repos/${selection.fullName}/prs/${selection.number}/review-threads`,
  );
  assertResponseOk(
    response,
    `Live thread projection for ${selection.fullName}#${selection.number}`,
  );
  const actual = (await response.json()) as (Omit<ThreadTruth, "isResolved"> & {
    latestComment: unknown;
  })[];
  expect(actual.map(({ latestComment: _comment, ...thread }) => thread)).toEqual(threads);
  return threads;
}

async function assertLiveThreadPresentation(
  page: Page,
  selection: OpenPRSelection,
  threads: Awaited<ReturnType<typeof liveReviewThreads>>,
) {
  await page.goto("/", { waitUntil: "domcontentloaded" });
  await openPullRequestPanel(page, selection);
  const sidebar = page.getByTestId("pr-detail-sidebar");
  await expect(
    sidebar.getByText(`${threads.length} outstanding discussion threads remaining`, {
      exact: true,
    }),
  ).toBeVisible();
  for (const thread of threads) {
    await expect(sidebar.getByText(thread.path, { exact: true }).first()).toBeVisible();
  }
}

test("live review-thread projection distinguishes review-comment totals from unresolved discussions", async ({
  page,
  request,
}) => {
  const remaining = new Set(["resolved-with-comments", "unresolved"]);
  for await (const selection of liveOpenPullRequests(request)) {
    const threads = await compareLiveReviewThreads(request, selection);
    const witness = threads.length > 0 ? "unresolved" : "resolved-with-comments";
    if (!remaining.has(witness)) {
      continue;
    }
    const truth = await provePrTelemetry(request, selection);
    if (
      truth.kind !== "available" ||
      (witness === "resolved-with-comments" && truth.reviewCommentCount === 0)
    ) {
      continue;
    }
    await assertLiveThreadPresentation(page, selection, threads);
    remaining.delete(witness);
    if (remaining.size === 0) {
      break;
    }
  }
  expect(
    [...remaining],
    "Live GitHub review threads must supply distinct resolved and unresolved witnesses",
  ).toEqual([]);
});

async function ownedCommentTarget(request: APIRequestContext, kind: "issues" | "prs") {
  const dashboard = await ownedDashboardRepo(request);
  const owner = dashboard.full_name.split("/")[0];
  const index = await request.get("/api/github/repos");
  assertResponseOk(index, "Live owner-controlled repository index");
  const candidates = [
    dashboard,
    ...((await index.json()) as ReposResponse).repos.filter(
      (repo) => repo.full_name.startsWith(`${owner}/`) && repo.full_name !== dashboard.full_name,
    ),
  ];
  for (const repo of candidates) {
    const response = await request.get(`/api/github/repos/${repo.full_name}/${kind}`);
    assertResponseOk(response, `Owner-controlled ${kind} list for ${repo.full_name}`);
    const item = ((await response.json()) as ApiPullRequest[]).find(
      (candidate) => candidate.user.login === owner,
    );
    if (item !== undefined) {
      return itemSelectionFrom(repo, item);
    }
  }
  throw new Error(`An owner-authored live ${kind} target is required`);
}

async function openLiveCommentTarget(
  page: Page,
  target: OpenItemSelection,
  kind: "issues" | "prs",
) {
  await page.goto("/", { waitUntil: "domcontentloaded" });
  if (kind === "prs") {
    await openPullRequestPanel(page, target);
    return;
  }
  await page.getByRole("button", { name: /^Repos \d+/ }).click();
  const repoId = normalizedRepoTestId(target.fullName);
  await page.getByTestId(`sidebar-repo-${repoId}`).click({ position: { x: 8, y: 8 } });
  await page.getByTestId(`sidebar-subfolder-${repoId}-issues`).click();
  await page.getByTestId(`sidebar-issue-${repoId}-${target.number}`).first().click();
}

async function removeLiveTestComment(
  request: APIRequestContext,
  target: OpenItemSelection,
  body: string,
  id: number | undefined,
) {
  if (id === undefined) {
    for (let page = 1; ; page += 1) {
      const response = await request.get(
        `https://api.github.com/repos/${target.fullName}/issues/${target.number}/comments?per_page=100&page=${page}`,
        { headers: githubApiHeaders() },
      );
      assertResponseOk(response, "Cleanup lookup for temporary live integration comment");
      const comments = (await response.json()) as {
        id: number;
        body: string;
      }[];
      id = comments.find((comment) => comment.body === body)?.id;
      if (id !== undefined || comments.length < 100) {
        break;
      }
    }
  }
  if (id !== undefined) {
    const deleted = await request.delete(
      `https://api.github.com/repos/${target.fullName}/issues/comments/${id}`,
      { headers: githubApiHeaders() },
    );
    expect(deleted.status(), "Remove the temporary integration comment").toBe(204);
  }
}

for (const kind of ["issues", "prs"] as const) {
  test(`live ${kind} refresh failure is visible after an actual GitHub comment succeeds`, async ({
    page,
    request,
  }) => {
    const target = await ownedCommentTarget(request, kind);
    const path = `/api/github/repos/${target.fullName}/${kind}/${target.number}`;
    const commentPath = `/api/github/repos/${target.fullName}/issues/${target.number}/comments`;
    const body = `Temporary dashboard integration proof ${randomUUID()} (automatically deleted).`;
    let commentId: number | undefined;
    let failRefresh = false;
    await page.route(`**${path}`, async (route) => {
      if (failRefresh && route.request().method() === "GET") {
        await route.abort("failed");
      } else {
        await route.continue();
      }
    });
    try {
      const initial = page.waitForResponse(
        (response) =>
          new URL(response.url()).pathname === path && response.request().method() === "GET",
      );
      await openLiveCommentTarget(page, target, kind);
      expect((await initial).status(), "Initial live item load").toBe(200);
      const input = page.getByPlaceholder(
        kind === "issues" ? /Write a markdown comment/ : /Type commentary here/,
      );
      await input.fill(body);
      failRefresh = true;
      const posted = page.waitForResponse(
        (response) =>
          new URL(response.url()).pathname === commentPath &&
          response.request().method() === "POST",
      );
      await page
        .getByRole("button", {
          name: kind === "issues" ? "Comment" : "Post comment review",
          exact: true,
        })
        .click();
      const response = await posted;
      expect(response.status()).toBe(200);
      const comment = (await response.json()) as { id: number; body: string };
      commentId = comment.id;
      const github = await request.get(
        `https://api.github.com/repos/${target.fullName}/issues/comments/${commentId}`,
        { headers: githubApiHeaders() },
      );
      assertResponseOk(github, "Independent proof that GitHub stored the submitted comment");
      expect((await github.json()).body).toBe(body);
      await expect(
        page.getByText(
          kind === "issues"
            ? `Failed to refresh issue #${target.number}`
            : `Failed to refresh pull request #${target.number}`,
        ),
      ).toBeVisible();
    } finally {
      await removeLiveTestComment(request, target, body, commentId);
    }
  });

  test(`live ${kind} detail reports an actual comment transport failure`, async ({
    page,
    request,
  }, testInfo) => {
    const target = await ownedCommentTarget(request, kind);
    await page.route(
      `**/api/github/repos/${target.fullName}/issues/${target.number}/comments`,
      async (route) => {
        await route.abort("failed");
      },
    );
    await openLiveCommentTarget(page, target, kind);
    const failure = page.getByRole("alert", { name: "Comments unavailable" });
    await expect(failure).toBeVisible();
    await expect(failure).toContainText(/Failed to load comments:/);
    await expect(page.getByRole("status", { name: "Comment count unavailable" })).toBeVisible();
    await failure.screenshot({
      path: testInfo.outputPath("comments-unavailable.png"),
    });
  });

  test(`live ${kind} detail rejects a malformed comment response at the browser boundary`, async ({
    page,
    request,
  }, testInfo) => {
    const target = await ownedCommentTarget(request, kind);
    let observedLiveResponse = false;
    await page.route(
      `**/api/github/repos/${target.fullName}/issues/${target.number}/comments`,
      async (route) => {
        const actual = await route.fetch();
        expect(actual.status(), "Real comments endpoint must succeed before fault injection").toBe(
          200,
        );
        const comments = CommentSchema.array().parse(await actual.json());
        observedLiveResponse = true;
        await route.fulfill({ response: actual, json: [...comments, { id: null }] });
      },
    );
    await openLiveCommentTarget(page, target, kind);
    const failure = page.getByRole("alert", { name: "Comments unavailable" });
    await expect(failure).toBeVisible();
    await expect(failure).toContainText(/Invalid response payload:/);
    await expect(page.getByRole("status", { name: "Comment count unavailable" })).toBeVisible();
    expect(observedLiveResponse).toBe(true);
    await failure.screenshot({ path: testInfo.outputPath("comments-invalid-payload.png") });
  });
}

test("rapid repo project assignments settle to server-canonical project state", async ({
  page,
  request,
}) => {
  const projectName = `e2e-project-${Date.now()}`;
  const projectTopic = normalizeProjectTopicName(projectName);
  const reposResponse = (await (await request.get("/api/github/repos")).json()) as ReposResponse;
  const targetRepos = reposResponse.repos.slice(0, 3).map((repo) => repo.full_name);

  try {
    await page.goto("/", { waitUntil: "domcontentloaded" });
    await page.getByRole("button", { name: /^Repos \d+/ }).click();
    for (const repoFullName of targetRepos) {
      await createProjectFromAssignmentDialog(page, repoFullName, projectName);
    }

    await expect
      .poll(async () => {
        const tags = (await (await request.get("/api/github/projects")).json()) as ProjectTag[];
        return tags.find((tag) => tag.id === projectTopic)?.repos.length;
      })
      .toBe(3);
  } finally {
    await request.delete(`/api/github/projects/${projectTopic}`);
  }
});

test("opening a project dashboard does not apply the explorer project filter", async ({
  page,
  request,
}) => {
  const reposResponse = (await (await request.get("/api/github/repos")).json()) as ReposResponse;
  const projectName = `e2e-dashboard-${Date.now()}`;
  const projectTopic = normalizeProjectTopicName(projectName);
  const projectRepo = reposResponse.repos[0].full_name;

  try {
    await page.goto("/", { waitUntil: "domcontentloaded" });
    await page.getByRole("button", { name: /^Repos \d+/ }).click();
    await createProjectFromAssignmentDialog(page, projectRepo, projectName);
    await page.getByRole("button", { name: projectTopic }).first().click();

    await expect(page.getByRole("heading", { name: projectTopic })).toBeVisible();
    await expect(page.getByTestId("repo-card").filter({ hasText: projectRepo })).toBeVisible();
    await expect(page.getByText("Explorer filter:")).toBeVisible();
    await expect(page.getByText("Unchanged")).toBeVisible();
    await expect(page.getByText("Project:")).toHaveCount(0);
  } finally {
    await request.delete(`/api/github/projects/${projectTopic}`);
  }
});

test("repo right-click menu can create a project containing that repo", async ({
  page,
  request,
}) => {
  const projectName = `e2e-context-${Date.now()}`;
  const projectTopic = normalizeProjectTopicName(projectName);

  try {
    await page.goto("/", { waitUntil: "domcontentloaded" });
    await page.getByRole("button", { name: /^Repos \d+/ }).click();
    const firstRepoRow = page.locator("[data-testid^='sidebar-repo-']").first();
    await expect(firstRepoRow).toBeVisible();
    const projectRepo = await firstRepoRow
      .locator("[title^='dzackgarza/']")
      .first()
      .getAttribute("title");
    if (projectRepo === null || projectRepo.length === 0) {
      throw new Error("Visible sidebar repository row did not expose a full repository name.");
    }
    const projectRepoUrl = `https://github.com/${projectRepo}`;
    await page
      .getByTestId(`sidebar-repo-${normalizedRepoTestId(projectRepo)}`)
      .click({ button: "right" });
    await expect(page.getByTestId("context-open-github")).toHaveAttribute("href", projectRepoUrl);
    const manageProjects = page.getByRole("menuitem", {
      name: "Manage Projects",
    });
    await expect(manageProjects).toBeVisible({ timeout: 5_000 });
    await manageProjects.click();
    const dialog = page.getByTestId("project-assignment-dialog");
    await dialog.getByTestId("project-assignment-create-input").fill(projectName);
    await dialog.getByTestId("project-assignment-create-button").click();

    await expect
      .poll(async () => {
        const tags = (await (await request.get("/api/github/projects")).json()) as ProjectTag[];
        return tags.find((tag) => tag.name === projectTopic)?.repos;
      })
      .toEqual([projectRepo]);
  } finally {
    await request.delete(`/api/github/projects/${projectTopic}`);
  }
});

test("explorer right-click popup renders the canonical repo card clamped to the viewport", async ({
  page,
  request,
}) => {
  const reposPayload = (await (await request.get("/api/github/repos")).json()) as ReposResponse;
  const targetRepo = reposPayload.repos[0];
  if (targetRepo === undefined) {
    throw new Error("At least one live repository is required to prove the explorer card popup.");
  }

  await page.setViewportSize({ width: 1280, height: 520 });
  await page.goto("/", { waitUntil: "domcontentloaded" });
  await page.getByRole("button", { name: /^Repos \d+/ }).click();
  const explorerSurface = page.locator(".dockview-theme-abyss");

  const gridCard = explorerSurface
    .getByTestId("repo-card")
    .filter({ hasText: targetRepo.full_name })
    .first();
  await expect(gridCard).toBeVisible();
  const gridBox = await gridCard.boundingBox();
  assert(gridBox, "Grid repo card bounding box is required to anchor the right-click.");
  await gridCard.click({
    button: "right",
    position: { x: gridBox.width - 6, y: gridBox.height - 6 },
  });

  const popup = page.getByTestId("repo-context-popup");
  await expect(popup).toBeVisible();
  const popupCard = popup.getByTestId("repo-card");
  await expect(popupCard).toBeVisible();
  await expect(popupCard.getByText(targetRepo.full_name)).toBeVisible();
  await expect(popupCard.getByRole("button", { name: /^Open repository dashboard/ })).toBeVisible();
  await expect(popupCard.getByRole("link", { name: "GitHub" })).toHaveAttribute(
    "href",
    targetRepo.html_url,
  );

  const popupBox = await popup.boundingBox();
  const viewport = page.viewportSize();
  assert(popupBox && viewport, "Popup bounding box and viewport size are required.");
  expect(popupBox.x).toBeGreaterThanOrEqual(0);
  expect(popupBox.y).toBeGreaterThanOrEqual(0);
  expect(popupBox.x + popupBox.width).toBeLessThanOrEqual(viewport.width + 1);
  expect(popupBox.y + popupBox.height).toBeLessThanOrEqual(viewport.height + 1);

  await popupCard.getByRole("button", { name: "Manage projects" }).click();
  await expect(page.getByTestId("project-assignment-dialog")).toBeVisible();
});

interface LiveClaim {
  number: number;
  title: string;
}

interface LiveControlPR extends LiveClaim {
  headRefName: string;
  headRefOid: string;
  closingIssuesReferences: { nodes: LiveClaim[] };
}

interface LiveControlRepository {
  issues: { nodes: { number: number }[] };
  pullRequests: { nodes: LiveControlPR[] };
}

async function liveGraphQL<T>(
  request: APIRequestContext,
  query: string,
  variables: Record<string, string | number | null>,
): Promise<T> {
  const response = await request.post("https://api.github.com/graphql", {
    headers: githubApiHeaders(),
    data: { query, variables },
  });
  assertResponseOk(response, "Read GitHub control-plane truth");
  const payload = (await response.json()) as {
    data?: T;
    errors?: { message: string }[];
  };
  assert(
    (payload.errors === undefined || payload.errors.length === 0) &&
      payload.data !== undefined &&
      payload.data !== null,
    "GitHub GraphQL control-plane truth failed",
  );
  return payload.data;
}

async function liveControlRepository(request: APIRequestContext, fullName: string) {
  const [owner, repo] = fullName.split("/");
  const result = await liveGraphQL<{
    repository: LiveControlRepository | null;
  }>(
    request,
    `query ($owner: String!, $repo: String!) {
      repository(owner: $owner, name: $repo) {
        issues(states: OPEN, first: 50, orderBy: {field: UPDATED_AT, direction: DESC}) {
          nodes { number }
        }
        pullRequests(states: OPEN, first: 50, orderBy: {field: UPDATED_AT, direction: DESC}) {
          nodes { number title headRefName headRefOid closingIssuesReferences(first: 20) {
            nodes { number title }
          } }
        }
      }
    }`,
    { owner, repo },
  );
  assert(result.repository, `GitHub repository missing: ${fullName}`);
  return result.repository;
}

async function openLiveControlPlane(page: Page, fullName: string) {
  await page.goto("/", { waitUntil: "domcontentloaded" });
  await expect(page.getByText("Inbox")).toBeVisible({ timeout: 60_000 });
  await page.getByRole("button", { name: /^Repos \d+/ }).click();
  await page.getByPlaceholder("Search repositories").fill(fullName.split("/")[1]);
  await page.getByTestId(`repo-card-${fullName}`).click();
  await page.getByRole("button", { name: /Control Plane/ }).click();
  const controlPlane = page.getByTestId("repo-control-plane");
  await expect(controlPlane.getByText("GitHub Active Work")).toBeVisible({
    timeout: 120_000,
  });
  await expect(controlPlane.getByText("Linked PRs")).toBeVisible();
  await expect(controlPlane.getByText("Local Resume")).toBeVisible();
  await expect(controlPlane.getByText("QC Health")).toBeVisible();
  return controlPlane;
}

async function assertLiveControlClaims(controlPlane: Locator, expected: LiveControlRepository) {
  for (const [label, count] of [
    ["GitHub Active Work", expected.issues.nodes.length],
    ["Linked PRs", expected.pullRequests.nodes.length],
  ] as const) {
    await expect(
      controlPlane.getByText(label, { exact: true }).locator("..").getByText(String(count), {
        exact: true,
      }),
    ).toBeVisible();
  }

  for (const pr of expected.pullRequests.nodes) {
    const packets = controlPlane.getByTestId("resume-packet").filter({
      hasText: `PR #${pr.number}: ${pr.title}`,
    });
    await expect(packets.first()).toBeVisible();
    await expect(packets.first().getByText(pr.headRefName, { exact: true })).toBeVisible();
    await expect(
      packets.first().getByText(pr.headRefOid.slice(0, 8), { exact: true }),
    ).toBeVisible();

    for (const issue of pr.closingIssuesReferences.nodes) {
      const linkedPacket = packets.filter({
        hasText: `#${issue.number} ${issue.title}`,
      });
      await expect(linkedPacket).toHaveCount(1);
      await expect(linkedPacket).toBeVisible();
    }
  }
  if (!expected.pullRequests.nodes.length) {
    await expect(
      controlPlane.getByText("No active PR-to-issue resume packets found."),
    ).toBeVisible();
  }
  await expect(
    controlPlane
      .getByText("QC Health", { exact: true })
      .locator("..")
      .getByText(
        /^(current|stale|misconfigured|blocked_upstream|unverifiable|intentional_exception)$/,
      ),
  ).toBeVisible();
}

test("repo control plane answers live active-work, PR claim, local resume, and QC questions", async ({
  page,
  request,
}) => {
  const fullName = "dzackgarza/github-dashboard";
  const expected = await liveControlRepository(request, fullName);
  const root = realpathSync(
    execFileSync("git", ["rev-parse", "--show-toplevel"], {
      encoding: "utf8",
    }).trim(),
  );
  const branch = execFileSync("git", ["branch", "--show-current"], {
    encoding: "utf8",
  }).trim();
  const controlPlane = await openLiveControlPlane(page, fullName);
  await assertLiveControlClaims(controlPlane, expected);
  const local = controlPlane.getByText("Local Resume", { exact: true }).locator("..");
  await expect(local.getByText(root, { exact: true })).toBeVisible();
  await expect(
    local.getByText(branch.length === 0 ? "no branch" : branch, {
      exact: true,
    }),
  ).toBeVisible();
});

interface LiveClaimRepositoryPage {
  viewer: {
    repositories: {
      nodes: {
        nameWithOwner: string;
        isArchived: boolean;
        pullRequests: {
          nodes: { closingIssuesReferences: { nodes: { number: number }[] } }[];
        };
      }[];
      pageInfo: { hasNextPage: boolean; endCursor: string | null };
    };
  };
}

async function findLiveLinkedRepository(request: APIRequestContext): Promise<string> {
  let cursor: string | null = null;
  do {
    const result: LiveClaimRepositoryPage = await liveGraphQL<LiveClaimRepositoryPage>(
      request,
      `query ($cursor: String) {
        viewer {
          repositories(first: 50, after: $cursor, affiliations: [OWNER, COLLABORATOR, ORGANIZATION_MEMBER],
            orderBy: {field: PUSHED_AT, direction: DESC}) {
            nodes { nameWithOwner isArchived pullRequests(first: 10, states: OPEN) {
              nodes { closingIssuesReferences(first: 1) { nodes { number } } }
            } }
            pageInfo { hasNextPage endCursor }
          }
        }
      }`,
      { cursor },
    );
    const repositories = result.viewer.repositories;
    const linked = repositories.nodes.find(
      (repo) =>
        !repo.isArchived &&
        repo.pullRequests.nodes.some((pr) => pr.closingIssuesReferences.nodes.length > 0),
    );
    if (linked !== undefined) {
      return linked.nameWithOwner;
    }
    cursor = repositories.pageInfo.hasNextPage ? repositories.pageInfo.endCursor : null;
  } while (cursor !== null);
  throw new Error(
    "Live linked-PR proof requires an accessible open PR with a GitHub closing issue reference.",
  );
}

test("repo control plane renders live GitHub issue-to-PR claims", async ({ page, request }) => {
  const fullName = await findLiveLinkedRepository(request);
  const expected = await liveControlRepository(request, fullName);
  assert(
    expected.pullRequests.nodes.some((pr) => pr.closingIssuesReferences.nodes.length > 0),
    "The selected repository must still have a live linked PR.",
  );
  const controlPlane = await openLiveControlPlane(page, fullName);
  await assertLiveControlClaims(controlPlane, expected);
});

interface LiveDetailControl {
  isDraft: boolean;
  closingIssuesReferences: {
    nodes: { number: number; title: string; state: "OPEN" | "CLOSED"; url: string }[];
  };
  reviewThreads: { pageInfo: { hasNextPage: boolean } };
}

async function liveDetailControl(request: APIRequestContext, selection: OpenPRSelection) {
  const result = await liveGraphQL<{ repository: { pullRequest: LiveDetailControl } | null }>(
    request,
    `query ($owner: String!, $name: String!, $number: Int!) {
      repository(owner: $owner, name: $name) {
        pullRequest(number: $number) {
          isDraft
          closingIssuesReferences(first: 100) { nodes { number title state url } }
          reviewThreads(first: 100) { pageInfo { hasNextPage } }
        }
      }
    }`,
    { owner: selection.owner, name: selection.name, number: selection.number },
  );
  assert(result.repository?.pullRequest, "GitHub PR control-plane truth is missing");
  return result.repository.pullRequest;
}

test("PR detail preserves live GitHub issue claims, draft, truncation and QC projection", async ({
  page,
  request,
}) => {
  let witness: { selection: OpenPRSelection; truth: LiveDetailControl } | undefined;
  for await (const selection of liveOpenPullRequests(request)) {
    const truth = await liveDetailControl(request, selection);
    if (truth.closingIssuesReferences.nodes.length === 0) {
      continue;
    }
    if (
      (await readLivePrTelemetry(githubApiHeaders(), selection.fullName, selection.number)).kind !==
      "available"
    ) {
      continue;
    }
    witness = { selection, truth };
    break;
  }
  assert(witness, "Live linked PR with readable telemetry is required");
  const { selection, truth } = witness;
  const { fullName, number } = selection;
  const response = await request.get(`/api/github/repos/${fullName}/prs/${number}/details`);
  assertResponseOk(response, "Live PR detail control-plane projection");
  const details = PullRequestDetailSchema.parse(await response.json());
  expect(details.is_draft).toBe(truth.isDraft);
  expect(details.review_threads_truncated).toBe(truth.reviewThreads.pageInfo.hasNextPage);
  expect(details.closing_issues).toEqual(
    expect.arrayContaining(truth.closingIssuesReferences.nodes),
  );
  expect(details.qc_health).toEqual(
    expect.objectContaining({
      source: expect.stringMatching(/^(local_doctor|qc_doctor_check|unavailable)$/),
      global_status: expect.stringMatching(
        /^(current|stale|misconfigured|blocked_upstream|unverifiable|intentional_exception)$/,
      ),
    }),
  );
  await page.goto("/", { waitUntil: "domcontentloaded" });
  await expect(page.getByText("Inbox")).toBeVisible({ timeout: 60_000 });
  await openPullRequestPanel(page, selection);
  const sidebar = page.getByTestId("pr-detail-sidebar");
  for (const issue of truth.closingIssuesReferences.nodes) {
    await expect(
      sidebar.getByRole("link", { name: `#${issue.number} ${issue.title}` }),
    ).toHaveAttribute("href", issue.url);
  }
  await expect(sidebar.getByText(details.qc_health.global_status, { exact: true })).toBeVisible();
  await expect(page.getByTestId("pr-draft-status")).toHaveText(
    truth.isDraft ? "Draft" : "Not a draft",
  );
});

test("PR detail QC projection agrees with the real local doctor target", async ({ request }) => {
  const fullName = "dzackgarza/github-dashboard";
  const prs = await request.get(
    `https://api.github.com/repos/${fullName}/pulls?state=all&per_page=30`,
    { headers: githubApiHeaders() },
  );
  assertResponseOk(prs, "Read actual PR candidates for the local dashboard checkout");
  const candidates = (await prs.json()) as ApiPullRequest[];
  let number: number | undefined;
  for (const candidate of candidates) {
    if (
      (await readLivePrTelemetry(githubApiHeaders(), fullName, candidate.number)).kind ===
      "available"
    ) {
      number = candidate.number;
      break;
    }
  }
  assert(
    number !== undefined,
    "A dashboard PR with readable telemetry is required for local QC proof",
  );
  const root = realpathSync(
    execFileSync("git", ["rev-parse", "--show-toplevel"], { encoding: "utf8" }).trim(),
  );
  const independent = spawnSync(
    "uvx",
    [
      "--python",
      "3.14",
      "--from",
      "git+https://github.com/dzackgarza/ai-review-ci",
      "ai-review-ci",
      "doctor",
      "--target",
      root,
      "--json",
    ],
    { encoding: "utf8", timeout: 60_000 },
  );
  assert(
    independent.error === undefined && independent.stdout.trim() !== "",
    "Independent native QC doctor must produce JSON",
  );
  const expected = JSON.parse(independent.stdout) as {
    global_status: string;
    target: { root: string; head: string; remote: string };
  };
  expect(expected.target.root).toBe(root);
  const response = await request.get(`/api/github/repos/${fullName}/prs/${number}/details`);
  assertResponseOk(response, "Read actual local QC projection from the PR route");
  const detail = PullRequestDetailSchema.parse(await response.json());
  expect(detail.qc_health.source).toBe("local_doctor");
  expect(detail.qc_health.global_status).toBe(expected.global_status);
  expect(detail.qc_health.payload?.target).toEqual(expected.target);
});
