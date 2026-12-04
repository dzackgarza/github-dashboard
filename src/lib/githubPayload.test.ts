import { expect, it } from "vitest";
import * as z from "zod";
import { CommentSchema, readCommentsResult, readPayload } from "./githubPayload";

it("rejects a malformed comment at the response parser used by issue and PR details", async () => {
  const valid = {
    id: 1,
    body: "A valid comment",
    created_at: "2026-01-01T00:00:00Z",
    user: { login: "user", avatar_url: "" },
  };
  expect(await readPayload(Response.json([valid]), z.array(CommentSchema))).toEqual([valid]);
  const invalid = { ...valid, id: false, body: "unvalidated comment" };
  await expect(readPayload(Response.json([invalid]), z.array(CommentSchema))).rejects.toThrow(
    /Invalid response payload: 0\.id/,
  );
  const failure = await readCommentsResult(Promise.resolve(Response.json([invalid])));
  expect(failure.kind).toBe("unavailable");
  if (failure.kind !== "unavailable") {
    throw new Error("Malformed comment was accepted");
  }
  expect(failure.reason).toBe("invalid_payload");
  await expect(readPayload(Response.json(invalid), CommentSchema)).rejects.toThrow(
    /Invalid response payload: id/,
  );
});

it("distinguishes a verified empty comment list from HTTP and transport failures", async () => {
  const empty = await readCommentsResult(Promise.resolve(Response.json([])));
  expect(empty.kind).toBe("ready");
  if (empty.kind !== "ready") {
    throw new Error("Verified empty comments were rejected");
  }
  expect(empty.comments.length).toBe(0);
  const http = await readCommentsResult(Promise.resolve(new Response(null, { status: 503 })));
  expect(http.kind).toBe("unavailable");
  if (http.kind !== "unavailable") {
    throw new Error("HTTP error was accepted");
  }
  expect(http.reason).toBe("http");
  const transport = await readCommentsResult(Promise.reject(new TypeError("disconnected")));
  expect(transport.kind).toBe("unavailable");
  if (transport.kind !== "unavailable") {
    throw new Error("Transport error was accepted");
  }
  expect(transport.reason).toBe("transport");
});
