import * as z from "zod";

export const CheckSuiteConclusionSchema = z.enum([
  "action_required",
  "cancelled",
  "timed_out",
  "failure",
  "neutral",
  "skipped",
  "stale",
  "startup_failure",
  "success",
]);

export type CheckSuiteConclusion = z.infer<typeof CheckSuiteConclusionSchema>;

export function checkSuiteState(
  conclusion: CheckSuiteConclusion | null | undefined,
): "success" | "failure" | "pending" {
  if (conclusion === null || conclusion === undefined) {
    return "pending";
  }
  return conclusion === "success" || conclusion === "neutral" || conclusion === "skipped"
    ? "success"
    : "failure";
}
