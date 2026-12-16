import { AsyncLocalStorage } from "node:async_hooks";
import path from "node:path";

// A command owns its paths through queueing, processing and the final upload.
// Drafts can outlive the command that downloaded their media.
const scope = new AsyncLocalStorage<Set<string>>();
const running = new Set<Set<string>>();
const drafts = new Set<string>();

export async function withTempFiles<T>(run: () => Promise<T>): Promise<T> {
  const files = new Set<string>();
  running.add(files);
  try {
    return await scope.run(files, run);
  } finally {
    running.delete(files);
  }
}

export function tempPath(root: string, name: string): string {
  const file = path.join(root, name);
  scope.getStore()?.add(path.resolve(file));
  return file;
}

export function protectDraft(file: string): void {
  drafts.add(path.resolve(file));
}

export function releaseDraft(file: string): void {
  drafts.delete(path.resolve(file));
}

// Both sweepers run synchronously, so a single snapshot covers the entire walk.
export function activeTempPaths(): Set<string> {
  const paths = new Set(drafts);
  for (const files of running) for (const file of files) paths.add(file);
  return paths;
}

// If one branch fails, the other may still be writing to the same workspace.
export async function waitForMediaPair<A, B>(
  tasks: [Promise<A>, Promise<B>],
  cleanup?: (value: A | B) => void,
): Promise<[A, B]> {
  const [first, second] = await Promise.allSettled(tasks);
  if (first.status === "rejected") {
    if (second.status === "fulfilled") cleanup?.(second.value);
    throw first.reason;
  }
  if (second.status === "rejected") {
    cleanup?.(first.value);
    throw second.reason;
  }
  return [first.value, second.value];
}
