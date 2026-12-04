import { type ChildProcess, spawn } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import { expect, type Page, test } from "@playwright/test";

let child: ChildProcess | undefined;
let baseUrl: string;

test.beforeAll(async () => {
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
  baseUrl = "http://127.0.0.1:" + port;
  child = spawn(
    "node",
    [
      "--import",
      "tsx",
      "--import",
      new URL("../fixtures/security-alert-api.mjs", import.meta.url).href,
      "server.ts",
    ],
    {
      env: {
        ...process.env,
        PORT: String(port),
        GITHUB_TOKEN: "fixture-not-a-credential",
        DASHBOARD_BROWSER_FIXTURE: "1",
      },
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
});

test.afterAll(async () => {
  if (child !== undefined && child.exitCode === null && child.signalCode === null) {
    const exited = once(child, "exit");
    child.kill("SIGTERM");
    await exited;
  }
});

async function openRepoList(page: Page) {
  await page.goto(baseUrl, { waitUntil: "domcontentloaded" });
  await page.getByRole("button", { name: /^Repos \d+/ }).click();
}

async function openItem(page: Page, repo: string, kind: "prs" | "issues") {
  await openRepoList(page);
  const id = "fixture-" + repo;
  await page.getByTestId("sidebar-repo-" + id).click({ position: { x: 8, y: 8 } });
  await page.getByTestId("sidebar-subfolder-" + id + "-" + kind).click();
  await page
    .getByTestId("sidebar-" + (kind === "prs" ? "pr-" + id + "-1" : "issue-" + id + "-2"))
    .click();
}

test("browser distinguishes disabled, zero and unreadable security telemetry", async ({ page }) => {
  await openItem(page, "disabled", "prs");
  await expect(page.getByText("Security scanning is not fully enabled.")).toBeVisible();
  await expect(page.getByText("Not enabled", { exact: true })).toHaveCount(2);
  await expect(page.getByText("No GitHub security alerts reported.")).toHaveCount(0);
  await openItem(page, "zero", "prs");
  await expect(page.getByText("No GitHub security alerts reported.")).toBeVisible();
  await expect(page.getByText("Not enabled", { exact: true })).toHaveCount(0);
  await openItem(page, "forbidden", "prs");
  await expect(page.getByText(/PR details endpoint failed with 502/)).toBeVisible();
  await expect(page.getByText("No GitHub security alerts reported.")).toHaveCount(0);
});

for (const repo of ["malformed-alert", "duplicate-alert", "overlapping-pages"]) {
  test("browser rejects unverifiable alert counts for " + repo, async ({ page }) => {
    await openItem(page, repo, "prs");
    await expect(page.getByText(/PR details endpoint failed with 502/)).toBeVisible();
    await expect(page.getByText("No GitHub security alerts reported.")).toHaveCount(0);
    await expect(page.getByText("Not enabled", { exact: true })).toHaveCount(0);
  });
}

for (const kind of ["issues", "prs"] as const) {
  test(
    "browser surfaces " + kind + " refresh failure after successful comment",
    async ({ page }) => {
      await openItem(page, "zero", kind);
      const input = page.getByPlaceholder(
        kind === "issues" ? /Write a markdown comment/ : /Type commentary here/,
      );
      await input.fill("Fixture comment");
      await page
        .getByRole("button", {
          name: kind === "issues" ? "Comment" : "Post comment review",
          exact: true,
        })
        .click();
      await expect(
        page.getByText(
          kind === "issues" ? /Failed to refresh issue #2/ : /Failed to refresh pull request #1/,
        ),
      ).toBeVisible();
    },
  );
}

test("project creation refuses empty and invalid topic names", async ({ page }) => {
  await openRepoList(page);
  const card = page.getByTestId("repo-card").filter({ hasText: "fixture/disabled" }).first();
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

for (const kind of ["issues", "prs"] as const) {
  test("opening " + kind + " detail makes only single-item summary requests", async ({ page }) => {
    await openRepoList(page);
    const repo = "disabled";
    const id = "fixture-" + repo;
    await page.getByTestId("sidebar-repo-" + id).click({ position: { x: 8, y: 8 } });
    await page.getByTestId("sidebar-subfolder-" + id + "-" + kind).click();
    const number = kind === "issues" ? 2 : 1;
    const row = page.getByTestId(
      "sidebar-" + (kind === "prs" ? "pr-" : "issue-") + id + "-" + number,
    );
    await expect(row).toBeVisible();
    const path = "/api/github/repos/fixture/" + repo + "/" + kind;
    const paths: string[] = [];
    page.on("request", (request) => {
      const pathname = new URL(request.url()).pathname;
      if (pathname === path || pathname === path + "/" + number) {
        paths.push(pathname);
      }
    });
    await row.click();
    await expect(
      page.getByText(kind === "issues" ? "Issue #2" : "Pull Request #1", { exact: true }),
    ).toBeVisible();
    expect(paths).toContain(path + "/" + number);
    expect(paths).not.toContain(path);
  });
}

for (const kind of ["issues", "prs"] as const) {
  test("browser rejects malformed " + kind + " comment payloads", async ({ page }) => {
    const number = kind === "issues" ? 2 : 1;
    await page.route(
      "**/api/github/repos/fixture/disabled/issues/" + number + "/comments",
      async (route) => {
        await route.fulfill({
          json: [
            {
              id: false,
              body: "unvalidated comment",
              created_at: "2026-01-01T00:00:00Z",
              user: { login: "fixture", avatar_url: "" },
            },
          ],
        });
      },
    );
    await openItem(page, "disabled", kind);
    await expect(page.getByText(/Failed to load comments:.*id/)).toBeVisible({ timeout: 3000 });
    await expect(page.getByText("unvalidated comment")).toHaveCount(0);
  });
}

test("review threads distinguish file-level, single-line and range locations", async ({ page }) => {
  await openItem(page, "thread-locations", "prs");
  await expect(page.getByText("5 outstanding discussion threads remaining")).toBeVisible();
  await expect(page.getByText("File-level thread", { exact: true })).toBeVisible();
  await expect(page.getByText("Line 12", { exact: true })).toBeVisible();
  await expect(page.getByText("Line 13", { exact: true })).toBeVisible();
  await expect(page.getByText("Lines 15-19", { exact: true })).toBeVisible();
  await expect(page.getByText("Lines 21- · outdated", { exact: true })).toBeVisible();
});

test("lists without upstream ETags remain unconditional on subsequent requests", async ({
  request,
}) => {
  for (const kind of ["issues", "prs"]) {
    const endpoint = baseUrl + "/api/github/repos/fixture/no-etag/" + kind;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const response = await request.get(endpoint);
      expect(response.status()).toBe(200);
      expect(await response.json()).toEqual([
        expect.objectContaining({ title: "Unconditional item" }),
      ]);
    }
  }
});

test("browser displays aggregate check suite state and individual conclusions", async ({
  page,
}) => {
  await openItem(page, "checks-failed", "prs");
  await expect(page.getByText("CI Status: FAILURE", { exact: true })).toBeVisible();
  await expect(page.getByText("timed_out", { exact: true })).toBeVisible();
  await openItem(page, "checks-pending", "prs");
  await expect(page.getByText("CI Status: PENDING", { exact: true })).toBeVisible();
  await expect(page.getByText("in_progress", { exact: true })).toBeVisible();
  await openItem(page, "checks-neutral", "prs");
  await expect(page.getByText("CI Status: SUCCESS", { exact: true })).toBeVisible();
  await expect(page.getByText("Unattributed check suite", { exact: true })).toBeVisible();
  await expect(page.getByText("neutral", { exact: true })).toBeVisible();
});

test("inbox distinguishes unavailable PR comment count from zero", async ({ page }) => {
  await page.goto(baseUrl, { waitUntil: "domcontentloaded" });
  const unknown = page.getByTestId("inbox-item-pr-fixture-disabled-1");
  const known = page.getByTestId("inbox-item-pr-fixture-zero-1");
  await expect(unknown).toContainText("Comment count unavailable");
  await expect(known).toContainText("0 comments");
});
