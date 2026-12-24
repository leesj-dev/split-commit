import { execFileSync } from "node:child_process";

export function commandErrorMessage(error: unknown): string {
  const message =
    error && typeof error === "object" && "stderr" in error
      ? String(error.stderr)
      : String(error);
  return message.trim();
}

export function runGit(cwd: string, args: string[]): string {
  try {
    return execFileSync("git", args, {
      cwd,
      encoding: "utf8",
      maxBuffer: 64 * 1024 * 1024,
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch (error) {
    throw new Error(`git ${args.join(" ")} failed: ${commandErrorMessage(error)}`);
  }
}

export function tryGit(cwd: string, args: string[]): string | null {
  try {
    return runGit(cwd, args);
  } catch {
    return null;
  }
}

export function headCommit(root: string): string {
  return runGit(root, ["rev-parse", "HEAD"]).trim();
}

export function headTree(root: string): string {
  return runGit(root, ["rev-parse", "HEAD^{tree}"]).trim();
}
