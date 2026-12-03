export function invariant(condition: unknown, message: string): asserts condition {
  if (!Boolean(condition)) {
    throw new Error(message);
  }
}
