import assert from "node:assert/strict";
import type { SecurityPageResponse } from "./githubTelemetry";

interface GraphqlEnvelope<T> {
  data?: T;
  errors?: { message: string }[];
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
    throw new Error(`GitHub GraphQL request failed with status ${response.status}.`);
  }
  const payload = (await response.json()) as GraphqlEnvelope<T>;
  if (payload.errors && payload.errors.length > 0) {
    throw new Error(
      `GitHub GraphQL request failed: ${payload.errors.map((error) => error.message).join("; ")}`,
    );
  }
  assert(
    typeof payload.data === "object" && payload.data !== null && !Array.isArray(payload.data),
    "GitHub GraphQL response data is missing or not an object.",
  );
  return payload.data;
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
