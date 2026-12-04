const nativeFetch = globalThis.fetch;
const browserFixture = process.env.DASHBOARD_BROWSER_FIXTURE === "1";
const refreshFailures = new Set();
const fixtureUser = { login: "fixture", avatar_url: "", html_url: "https://github.com/fixture" };
function fixtureItem(repo, number, title, kind) {
  return {
    number, title, body: "Fixture item", state: "open",
    user: fixtureUser, labels: [], comments: 0,
    html_url: "https://github.com/fixture/" + repo + "/" + kind + "/" + number,
    created_at: "2026-01-01T00:00:00Z", updated_at: "2026-01-01T00:00:00Z",
    head: { sha: "0123456789abcdef", ref: "branch" }, base: { ref: "main", repo: { id: 12345, full_name: "fixture/" + repo } },
    review_comments: 0,
  };
}
globalThis.fetch = async (input, init) => {
  const url = new URL(input instanceof Request ? input.url : String(input));
  if (url.origin !== "https://api.github.com") {
    return nativeFetch(input, init);
  }
  if (url.pathname === "/user") return Response.json(fixtureUser);
  if (url.pathname === "/user/repos") {
    const names = browserFixture ? ["empty", "disabled", "forbidden", "zero", "malformed-alert", "duplicate-alert", "overlapping-pages", "thread-locations", "checks-failed", "checks-pending", "checks-neutral", "archived"] : ["empty", "recent", "archived"];
    return Response.json(names.map((name, id) => ({
      id: id + 1, name, full_name: "fixture/" + name,
      archived: name === "archived", topics: [], updated_at: "2026-03-01T00:00:00Z",
      html_url: "https://github.com/fixture/" + name, owner: fixtureUser,
      description: "", language: "TypeScript", private: false, stargazers_count: 0, open_issues_count: 2
    })));
  }
  if (url.pathname === "/graphql") {
    const { query, variables } = JSON.parse(init.body);
    if (query.includes("query BranchHeads")) {
      if (variables.name === "html-error") return new Response("<html>Bad Gateway</html>", { status: 502 });
      if (variables.name === "partial-error") return Response.json({ data: { repository: { refs: { nodes: [], pageInfo: { hasNextPage: false } } } }, errors: [{ message: "GraphQL failed" }] });
      if (variables.name === "missing-data") return Response.json({});
      if (variables.name === "archived") throw new Error("Archived repository should not be queried");
      const nodes = variables.name === "empty" ? [] : [{
        name: "main", target: { __typename: "Commit", oid: "123456789abcdef", committedDate: "2026-01-01T00:00:00Z" }
      }];
      return Response.json({ data: { repository: { refs: { nodes, pageInfo: { hasNextPage: false, endCursor: null } } } } });
    }
    if (query.includes("query PullRequestReviewThreads")) {
      if (!Number.isInteger(variables.number)) {
        return Response.json({ errors: [{ message: "Variable $number of type Int! was provided invalid value" }] });
      }
      const nodes = variables.name === "thread-locations" ? [
        { id: "file", path: "file.ts", line: null, startLine: null, isOutdated: false },
        { id: "single", path: "single.ts", line: 12, startLine: null, isOutdated: false },
        { id: "same", path: "same.ts", line: 13, startLine: 13, isOutdated: false },
        { id: "range", path: "range.ts", line: 19, startLine: 15, isOutdated: false },
        { id: "partial", path: "partial.ts", line: null, startLine: 21, isOutdated: true }
      ].map(thread => ({ ...thread, isResolved: false, comments: { nodes: [] } })) : [];
      return Response.json({ data: { repository: { pullRequest: { reviewThreads: { nodes } } } } });
    }
    throw new Error("Unexpected GraphQL query");
  }
  const [, , owner, repo, ...parts] = url.pathname.split("/");
  if (owner !== "fixture") throw new Error("Unexpected GitHub owner");
  const path = parts.join("/");
  if (path === "pulls/1") {
    if (refreshFailures.has(repo + "/1")) return Response.json({ message: "Unavailable" }, { status: 503 });
    const item = fixtureItem(repo, 1, "Security telemetry", "pull");
    if (repo === "checks-neutral") item.review_comments = 5;
    if (repo === "missing-review-comment-count") delete item.review_comments;
    return Response.json(item);
  }
  if (path === "pulls" || path === "issues") {
    if (repo === "single-only") throw new Error("Single-item requests must not fetch lists");
    if ((repo === "issue-sync-failure" && path === "issues") ||
        (repo === "pr-sync-failure" && path === "pulls")) {
      return Response.json({ message: "Unavailable" }, { status: 503 });
    }
    if (repo === "invalid-sync" && path === "pulls") return Response.json({ message: "not an array" });
    if (repo === "no-etag") {
      if (new Headers(init.headers).has("If-None-Match")) throw new Error("No upstream ETag was provided");
      return Response.json([fixtureItem(repo, path === "pulls" ? 1 : 2, "Unconditional item", path)]);
    }
    if (repo === "sync-conditional") {
      if (url.searchParams.get("per_page") !== "50") throw new Error("Sync and list cache must use the same page size");
      const etag = '"' + path + '"';
      if (new Headers(init.headers).get("If-None-Match") === etag) {
        return new Response(null, { status: 304 });
      }
      return Response.json([fixtureItem(repo, path === "pulls" ? 1 : 2, "Conditional item", path)], { headers: { etag } });
    }
    const item = fixtureItem(repo, path === "pulls" ? 1 : 2,
      path === "pulls" ? "Security telemetry" : "Fixture issue", path === "pulls" ? "pull" : "issues");
    if (repo === "disabled" && path === "pulls") delete item.comments;
    return Response.json([item]);
  }
  if (path === "issues/2") {
    if (refreshFailures.has(repo + "/2")) return Response.json({ message: "Unavailable" }, { status: 503 });
    return Response.json(fixtureItem(repo, 2, "Fixture issue", "issues"));
  }
  if (/^issues\/[12]\/comments$/.test(path)) {
    if (init?.method === "POST") {
      refreshFailures.add(repo + "/" + path.split("/")[1]);
      return Response.json({ id: 1, body: JSON.parse(init.body).body, user: fixtureUser, created_at: "2026-01-01T00:00:00Z" }, { status: 201 });
    }
    return Response.json([]);
  }
  if (path === "pulls/1/files") return Response.json([]);
  if (path === "commits/0123456789abcdef/check-suites") {
    const success = { id: 1, status: "completed", conclusion: "success", app: { name: "CI" } };
    const failed = { id: 2, status: "completed", conclusion: "timed_out", app: { name: "Build" } };
    if (repo === "checks-failed") return Response.json({ total_count: 2, check_suites: [success, failed] });
    if (repo === "checks-pending") return Response.json({ total_count: 2, check_suites: [success, { id: 2, status: "in_progress", conclusion: null, app: { name: "Build" } }] });
    if (repo === "checks-neutral") return Response.json({ total_count: 2, check_suites: [success, { id: 2, status: "completed", conclusion: "neutral", app: null }] });
    if (repo === "checks-empty") return Response.json({ total_count: 0, check_suites: [] });
    if (repo === "checks-multipage" || repo === "checks-incomplete") {
      if (url.searchParams.get("per_page") !== "100") throw new Error("Check suites must request a known page size");
      if (url.searchParams.get("page") === "2") {
        return Response.json({ total_count: 101, check_suites: repo === "checks-incomplete" ? [] : [{ ...failed, id: 101 }] });
      }
      return Response.json({ total_count: 101, check_suites: Array.from({ length: 100 }, (_, i) => ({ ...success, id: i + 1 })) });
    }
    return Response.json({ total_count: 1, check_suites: [success] });
  }
  if (path === "code-scanning/alerts") {
    if (repo === "no-analysis") return Response.json({ message: "no analysis found" }, { status: 404 });
    if (repo === "code-disabled") return Response.json({ message: "Code scanning is not enabled for this repository." }, { status: 403 });
    if (repo === "code-disabled-settings" || repo === "code-disabled-retry") return Response.json({ message: "Code scanning is not enabled for this repository. Please enable code scanning in the repository settings." }, { status: 403, headers: repo === "code-disabled-retry" ? { "retry-after": "60" } : {} });
    if (repo === "code-disabled-near-match") return Response.json({ message: "Code scanning is not enabled for this repository. Resource not accessible by personal access token." }, { status: 403 });
    return Response.json([]);
  }
  if (path === "secret-scanning/alerts") {
    if (repo === "disabled") return Response.json({ message: "Secret scanning is disabled on this repository." }, { status: 404 });
    return Response.json([]);
  }
  if (path !== "dependabot/alerts") throw new Error("Unexpected API path: " + path);
  switch (repo) {
    case "disabled":
      return Response.json({ message: "Dependabot alerts are disabled for this repository." }, { status: 403 });
    case "forbidden":
      return Response.json({ message: "Resource not accessible by personal access token" }, { status: 403 });
    case "hidden":
      return Response.json({ message: "Not Found" }, { status: 404 });
    case "unauthenticated":
      return Response.json({ message: "Bad credentials" }, { status: 401 });
    case "rate-limited":
      return Response.json({ message: "API rate limit exceeded" }, { status: 403, headers: { "x-ratelimit-remaining": "0" } });
    case "secondary-limit":
      return Response.json({ message: "You have exceeded a secondary rate limit." }, { status: 403, headers: { "retry-after": "60" } });
    case "non-json":
      return new Response("<html>Bad Gateway</html>", { status: 502 });
    case "network-error":
      throw new TypeError("fetch failed");
    case "malformed-array":
      return Response.json({ message: "not an alert array" });
    case "malformed-alert":
      return Response.json([{ number: 1 }, { message: "not an alert" }]);
    case "duplicate-alert":
      return Response.json([{ number: 1 }, { number: 1 }]);
    case "unavailable":
      return Response.json({ message: "Service unavailable" }, { status: 503 });
    case "numeric-link":
    case "wrong-repository":
    case "malformed-link":
    case "changed-filter":
    case "multipage":
    case "later-page-failure":
    case "overlapping-pages":
    case "cycle":
    case "foreign-link": {
      if (url.searchParams.get("page") === "2") {
        if (repo === "later-page-failure") return Response.json({ message: "Forbidden" }, { status: 403 });
        if (repo === "overlapping-pages") return Response.json([{ number: 100 }]);
        if (repo === "cycle") return Response.json([{ number: 101 }], { headers: { link: "<" + url.href + '>; rel="next"' } });
        return Response.json([{ number: 101 }]);
      }
      const next = new URL(url);
      next.searchParams.set("page", "2");
      if (repo === "foreign-link") next.hostname = "example.invalid";
      if (repo === "numeric-link") next.pathname = "/repositories/12345/dependabot/alerts";
      if (repo === "wrong-repository") next.pathname = "/repositories/99999/dependabot/alerts";
      if (repo === "changed-filter") next.searchParams.set("state", "dismissed");
      if (repo === "malformed-link") return Response.json([{ number: 1 }], { headers: { link: "not-a-url; rel=next" } });
      return Response.json(Array.from({ length: 100 }, (_, i) => ({ number: i + 1 })), {
        headers: { link: "<" + next.href + '>; rel="next", <' + next.href + '>; rel="last"' },
      });
    }
    case "no-analysis":
    case "code-disabled":
    case "code-disabled-settings":
    case "code-disabled-retry":
    case "code-disabled-near-match":
    case "thread-locations":
    case "checks-failed":
    case "checks-pending":
    case "checks-neutral":
    case "checks-multipage":
    case "checks-incomplete":
    case "checks-empty":
    case "zero":
      return Response.json([]);
    default:
      throw new Error("Unexpected fixture repository: " + repo);
  }
};
