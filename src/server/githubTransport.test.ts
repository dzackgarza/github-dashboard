import { once } from "node:events";
import { createServer } from "node:http";
import { expect, it } from "vitest";
import {
  readGithubResponse,
  readGraphqlData,
  readRepositoryBranchBatch,
  readSecurityResponse,
} from "./githubTransport";

it("fails closed on a real HTTP non-JSON response and a disconnected transport", async () => {
  const server = createServer((request, response) => {
    if (request.url === "/disconnected") {
      request.socket.destroy();
    } else {
      response.writeHead(502, { "content-type": "text/html" });
      response.end("<html>Bad Gateway</html>");
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const address = server.address();
    if (address === null || typeof address === "string") {
      throw new Error("No HTTP listener address");
    }
    for (const path of ["/html", "/disconnected"]) {
      const response = fetch(`http://127.0.0.1:${address.port}${path}`).then(
        readGithubResponse<unknown>,
      );
      expect(await readSecurityResponse(response)).toBeUndefined();
    }
  } finally {
    const closed = once(server, "close");
    server.close();
    await closed;
  }
});

it("does not accept HTTP, partial GraphQL, or missing-data failures", async () => {
  await expect(
    readGraphqlData(new Response("<html>Bad Gateway</html>", { status: 502 })),
  ).rejects.toMatchObject({ name: "GithubGraphqlError", reason: "http", upstreamStatus: 502 });
  await expect(
    readGraphqlData(
      Response.json({
        data: { repository: { refs: [] } },
        errors: [{ message: "GraphQL failed" }],
      }),
    ),
  ).rejects.toMatchObject({ name: "GithubGraphqlError", reason: "graphql" });
  for (const data of [undefined, null, false, 0, "", [], "not an object"]) {
    await expect(readGraphqlData(Response.json({ data }))).rejects.toMatchObject({
      name: "GithubGraphqlError",
      reason: "invalid_payload",
    });
  }
  for (const response of [
    new Response("not JSON", { status: 200 }),
    Response.json(null),
    Response.json({ data: { repository: null }, errors: [{ message: false }] }),
  ]) {
    await expect(readGraphqlData(response)).rejects.toMatchObject({
      name: "GithubGraphqlError",
      reason: "invalid_payload",
    });
  }
  await expect(readGraphqlData(Response.json({ data: { repository: null } }))).resolves.toEqual({
    repository: null,
  });
});

it.each([502, 504])(
  "splits only timed-out repository reads and preserves every returned node (%i)",
  async (timeoutStatus) => {
    const calls: string[][] = [];
    const server = createServer((request, response) => {
      request.setEncoding("utf8");
      let body = "";
      request.on("data", (chunk: string) => {
        body += chunk;
      });
      request.on("end", () => {
        const {
          variables: { ids },
        } = JSON.parse(body) as { variables: { ids: string[] } };
        calls.push(ids);
        if (ids.includes("forbidden")) {
          response.writeHead(403);
          response.end();
        } else if (ids.length > 2 || ids.includes("unavailable")) {
          response.writeHead(timeoutStatus);
          response.end();
        } else {
          response.writeHead(200, { "content-type": "application/json" });
          response.end(JSON.stringify({ data: { nodes: ids.map((id) => ({ id })) } }));
        }
      });
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    try {
      const address = server.address();
      if (address === null || typeof address === "string") {
        throw new Error("No HTTP listener address");
      }
      const read = async (ids: string[]) =>
        readGraphqlData<{ nodes: { id: string }[] }>(
          await fetch(`http://127.0.0.1:${address.port}/graphql`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ variables: { ids } }),
          }),
        );
      const ids = ["a", "b", "c", "d", "e"];
      await expect(readRepositoryBranchBatch(ids, read)).resolves.toEqual(
        ids.map((id) => ({ id })),
      );
      expect(calls).toEqual([ids, ["a", "b"], ["c", "d", "e"], ["c"], ["d", "e"]]);
      calls.length = 0;
      await expect(readRepositoryBranchBatch(["a", "forbidden"], read)).rejects.toMatchObject({
        upstreamStatus: 403,
      });
      expect(calls).toEqual([["a", "forbidden"]]);
      calls.length = 0;
      await expect(readRepositoryBranchBatch(["unavailable"], read)).rejects.toMatchObject({
        upstreamStatus: timeoutStatus,
      });
      expect(calls).toEqual([["unavailable"]]);
    } finally {
      const closed = once(server, "close");
      server.close();
      await closed;
    }
  },
);
