import {
  existsSync,
  lstatSync,
  readFileSync,
  readlinkSync,
  type Stats,
} from "node:fs";
import path from "node:path";
import type { WorkingTreeChange } from "../types.js";
import { runGit, runGitBytes, tryGit } from "./runGit.js";
import { decodeText } from "./sourceText.js";

/** The mode Git records for a submodule, whose object is a commit. */
export const GITLINK_MODE = "160000";

function parseRawDiff(output: string): WorkingTreeChange[] {
  const fields = output.split("\0");
  if (fields.at(-1) === "") fields.pop();

  const changes: WorkingTreeChange[] = [];
  for (let index = 0; index < fields.length; ) {
    // --raw -z separates the metadata from literal paths, even for tabs and newlines.
    const header = fields[index++];
    const match = /^:(\d{6}) \d{6} \S+ \S+ (\S+)$/.exec(header ?? "");
    if (!match?.[1] || !match[2]) throw new Error("Malformed Git raw diff record");
    const [, oldMode, statusField] = match;
    const code = statusField[0];

    if (code === "R" || code === "C") {
      const oldPath = fields[index++];
      const newPath = fields[index++];
      if (!oldPath || !newPath) throw new Error("Malformed Git rename record");
      const similarity = Number.parseInt(statusField.slice(1), 10);
      changes.push({
        status: "renamed",
        oldMode,
        oldPath,
        newPath,
        ...(Number.isNaN(similarity) ? {} : { gitSimilarity: similarity }),
      });
      continue;
    }

    const filePath = fields[index++];
    if (!filePath) throw new Error("Malformed Git raw diff path");
    if (code === "M" || code === "T" || code === "U") {
      changes.push({ status: "modified", oldMode, oldPath: filePath, newPath: filePath });
    } else if (code === "A") {
      changes.push({ status: "added", newPath: filePath });
    } else if (code === "D") {
      changes.push({ status: "deleted", oldMode, oldPath: filePath });
    }
  }
  return changes;
}

function readHeadFile(root: string, filePath: string): string {
  return decodeText(runGitBytes(root, ["cat-file", "blob", `HEAD:${filePath}`]));
}

export function submoduleCommit(root: string, filePath: string): string {
  return runGit(path.join(root, filePath), ["rev-parse", "HEAD"]).trim();
}

/** Edits inside a submodule belong to its own repository, not to this one. */
function isSubmoduleWithSameCommit(root: string, change: WorkingTreeChange): boolean {
  return (
    change.status === "modified" &&
    change.oldMode === GITLINK_MODE &&
    change.newMode === GITLINK_MODE &&
    runGit(root, ["rev-parse", `HEAD:${change.oldPath}`]).trim() ===
      submoduleCommit(root, change.newPath!)
  );
}

export function regularFileMode(stat: Stats): string {
  return stat.mode & 0o111 ? "100755" : "100644";
}

function readWorkingFile(root: string, filePath: string): string | undefined {
  const absolutePath = path.join(root, filePath);
  if (!existsSync(absolutePath)) return undefined;
  return lstatSync(absolutePath).isSymbolicLink()
    ? readlinkSync(absolutePath)
    : decodeText(readFileSync(absolutePath));
}

function readWorkingMode(root: string, filePath: string): string | undefined {
  const absolutePath = path.join(root, filePath);
  if (!existsSync(absolutePath)) return undefined;
  const stat = lstatSync(absolutePath);
  if (stat.isSymbolicLink()) return "120000";
  if (stat.isDirectory()) return GITLINK_MODE;
  if (!stat.isFile()) return undefined;
  return regularFileMode(stat);
}

export interface CollectedChanges {
  root: string;
  changes: WorkingTreeChange[];
}

export function collectChanges(cwd = process.cwd()): CollectedChanges {
  const rootOutput = tryGit(cwd, ["rev-parse", "--show-toplevel"]);
  if (!rootOutput) throw new Error(`Not a Git repository: ${cwd}`);
  const root = path.resolve(rootOutput.trim());

  if (!tryGit(root, ["rev-parse", "--verify", "HEAD"])) {
    throw new Error("split-commit needs an initial commit to compare against");
  }

  const diff = runGit(root, [
    "diff",
    "HEAD",
    "--raw",
    "-z",
    "--find-renames",
    "--no-ext-diff",
    "--",
  ]);
  const trackedChanges = parseRawDiff(diff);

  const untrackedPaths = runGit(root, [
    "ls-files",
    "--others",
    "--exclude-standard",
    "--exclude=.split-commit/**",
    "-z",
  ])
    .split("\0")
    .filter(Boolean);
  const nestedRepository = untrackedPaths.find((filePath) => filePath.endsWith("/"));
  if (nestedRepository) {
    throw new Error(
      `Untracked nested Git repository: ${nestedRepository} (ignore it or add it as a submodule)`,
    );
  }

  // A staged deletion followed by an untracked recreation at the same path is
  // one working-tree modification, not a delete/add pair.
  const deletedPaths = new Map(
    trackedChanges
      .filter((change) => change.status === "deleted")
      .map((change) => [change.oldPath!, change] as const),
  );
  const recreatedPaths = new Set(
    untrackedPaths.filter((filePath) => deletedPaths.has(filePath)),
  );
  const changes: WorkingTreeChange[] = [
    ...trackedChanges.filter(
      (change) => change.status !== "deleted" || !recreatedPaths.has(change.oldPath!),
    ),
    ...untrackedPaths.map((filePath): WorkingTreeChange =>
      recreatedPaths.has(filePath)
        ? { ...deletedPaths.get(filePath)!, status: "modified", newPath: filePath, untracked: true }
        : { status: "added", newPath: filePath, untracked: true },
    ),
  ];

  for (const change of changes) {
    if (change.oldPath && change.oldMode !== GITLINK_MODE) {
      change.oldContent = readHeadFile(root, change.oldPath);
    }
    if (change.newPath) {
      const mode = readWorkingMode(root, change.newPath);
      if (mode) change.newMode = mode;
      const content =
        mode === GITLINK_MODE ? undefined : readWorkingFile(root, change.newPath);
      if (content !== undefined) change.newContent = content;
    }
  }

  const committable = changes.filter((change) => !isSubmoduleWithSameCommit(root, change));
  committable.sort((left, right) =>
    (left.newPath ?? left.oldPath ?? "").localeCompare(
      right.newPath ?? right.oldPath ?? "",
    ),
  );
  return { root, changes: committable };
}
