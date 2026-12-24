import { execFileSync } from "node:child_process";

export function commandErrorMessage(error: unknown): string {
  if (!(error instanceof Error)) return String(error).trim();
  const { code, path: executable, stderr } = error as NodeJS.ErrnoException & {
    stderr?: Buffer | string | null;
  };
  if (code === "ENOENT" && executable) {
    return `could not run ${JSON.stringify(executable)}; check that it is installed and on PATH`;
  }
  // A process that could not start or was killed may leave no stderr.
  return String(stderr ?? "").trim() || error.message.trim();
}

export function runGitBytes(cwd: string, args: string[]): Buffer {
  try {
    return execFileSync("git", args, {
      cwd,
      encoding: "buffer",
      maxBuffer: 64 * 1024 * 1024,
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch (error) {
    throw new Error(`git ${args.join(" ")} failed: ${commandErrorMessage(error)}`);
  }
}

export function runGit(cwd: string, args: string[]): string {
  return runGitBytes(cwd, args).toString("utf8");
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
