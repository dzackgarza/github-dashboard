import * as z from "zod";
import type { SecurityPageResponse } from "./githubTelemetry";

const GraphqlEnvelope = z.object({
  data: z.unknown().optional(),
  errors: z.array(z.object({ message: z.string() })).optional(),
});

export class GithubGraphqlError extends Error {
  constructor(
    readonly reason: "http" | "graphql" | "invalid_payload",
    message: string,
    readonly upstreamStatus?: number,
  ) {
    super(message);
    this.name = "GithubGraphqlError";
  }
}

export async function readGithubResponse<T>(response: Response) {
  return {
    data: response.status === 304 ? undefined : ((await response.json()) as T),
    status: response.status,
    headers: response.headers,
  };
}

export async function readGraphqlData<T>(response: Response): Promise<T> {
  if (!response.ok) {
    throw new GithubGraphqlError(
      "http",
      `GitHub GraphQL request failed with status ${response.status}.`,
      response.status,
    );
  }
  let body: unknown;
  try {
    body = await response.json();
  } catch (error) {
    if (error instanceof SyntaxError) {
      throw new GithubGraphqlError("invalid_payload", "GitHub GraphQL response is not valid JSON.");
    }
    throw error;
  }
  const parsed = GraphqlEnvelope.safeParse(body);
  if (!parsed.success) {
    throw new GithubGraphqlError(
      "invalid_payload",
      "GitHub GraphQL response has an invalid envelope.",
    );
  }
  const { data, errors } = parsed.data;
  if (errors && errors.length > 0) {
    throw new GithubGraphqlError(
      "graphql",
      `GitHub GraphQL request failed: ${errors.map((error) => error.message).join("; ")}`,
    );
  }
  if (typeof data !== "object" || data === null || Array.isArray(data)) {
    throw new GithubGraphqlError(
      "invalid_payload",
      "GitHub GraphQL response data is missing or not an object.",
    );
  }
  return data as T;
}

export async function readRepositoryBranchBatch<T>(
  ids: string[],
  read: (ids: string[]) => Promise<{ nodes: T[] }>,
): Promise<T[]> {
  try {
    return (await read(ids)).nodes;
  } catch (error) {
    if (
      !(error instanceof GithubGraphqlError) ||
      error.reason !== "http" ||
      (error.upstreamStatus !== 502 && error.upstreamStatus !== 504) ||
      ids.length <= 1
    ) {
      throw error;
    }
    const middle = Math.floor(ids.length / 2);
    const first = await readRepositoryBranchBatch(ids.slice(0, middle), read);
    const second = await readRepositoryBranchBatch(ids.slice(middle), read);
    return [...first, ...second];
  }
}

export async function readSecurityResponse(
  request: Promise<SecurityPageResponse>,
): Promise<SecurityPageResponse | undefined> {
  try {
    return await request;
  } catch (error) {
    if (error instanceof TypeError || error instanceof SyntaxError) {
      return undefined;
    }
    throw error;
  }
}
