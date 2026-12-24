import { execFileSync, spawnSync } from "node:child_process";
import {
  closeSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readlinkSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { GITLINK_MODE, regularFileMode, submoduleCommit } from "./collectChanges.js";
import { commandErrorMessage, headCommit, headTree } from "./runGit.js";

export interface SetIndexOperation {
  kind: "set";
  path: string;
  mode: string;
  /** File bytes, a link target, or for a submodule its commit id. */
  content: Buffer;
}

export interface RemoveIndexOperation {
  kind: "remove";
  path: string;
}

export type IndexOperation = SetIndexOperation | RemoveIndexOperation;

export interface BuiltPatch {
  patch: Buffer;
  treeId: string;
}

interface GitOptions {
  env?: NodeJS.ProcessEnv;
  input?: Buffer;
}

const GIT_COMMAND_TIMEOUT_MS = 60_000;

function gitBuffer(root: string, args: string[], options: GitOptions = {}): Buffer {
  let inputDirectory: string | undefined;
  let inputDescriptor: number | undefined;
  try {
    if (options.input !== undefined) {
      inputDirectory = mkdtempSync(path.join(tmpdir(), "split-commit-stdin-"));
      const inputPath = path.join(inputDirectory, "input");
      writeFileSync(inputPath, options.input, { mode: 0o600 });
      inputDescriptor = openSync(inputPath, "r");
    }

    return execFileSync("git", args, {
      cwd: root,
      encoding: "buffer",
      maxBuffer: 128 * 1024 * 1024,
      timeout: GIT_COMMAND_TIMEOUT_MS,
      killSignal: "SIGKILL",
      stdio: [inputDescriptor ?? "ignore", "pipe", "pipe"],
      ...(options.env ? { env: options.env } : {}),
    });
  } catch (error) {
    throw new Error(`git ${args.join(" ")} failed: ${commandErrorMessage(error)}`);
  } finally {
    if (inputDescriptor !== undefined) closeSync(inputDescriptor);
    if (inputDirectory) rmSync(inputDirectory, { recursive: true, force: true });
  }
}

function gitText(root: string, args: string[], options: GitOptions = {}): string {
  return gitBuffer(root, args, options).toString("utf8").trim();
}

function temporaryIndexEnvironment(
  root: string,
  temporaryDirectory: string,
): NodeJS.ProcessEnv {
  const commonDirectory = path.resolve(
    root,
    gitText(root, ["rev-parse", "--git-common-dir"]),
  );
  const realObjectDirectory = path.join(commonDirectory, "objects");
  const temporaryObjectDirectory = path.join(temporaryDirectory, "objects");
  mkdirSync(temporaryObjectDirectory, { recursive: true });
  const alternates = [
    realObjectDirectory,
    process.env.GIT_ALTERNATE_OBJECT_DIRECTORIES,
  ].filter((value): value is string => Boolean(value));
  return {
    ...process.env,
    GIT_INDEX_FILE: path.join(temporaryDirectory, "index"),
    GIT_OBJECT_DIRECTORY: temporaryObjectDirectory,
    GIT_ALTERNATE_OBJECT_DIRECTORIES: alternates.join(path.delimiter),
  };
}

export function readWorkingTreeEntry(
  root: string,
  filePath: string,
): { mode: string; content: Buffer } {
  const absolutePath = path.join(root, filePath);
  const stat = lstatSync(absolutePath);
  if (stat.isSymbolicLink()) {
    return { mode: "120000", content: Buffer.from(readlinkSync(absolutePath)) };
  }
  if (stat.isDirectory()) {
    return { mode: GITLINK_MODE, content: Buffer.from(submoduleCommit(root, filePath)) };
  }
  if (!stat.isFile()) throw new Error(`Cannot stage non-file path: ${filePath}`);
  return { mode: regularFileMode(stat), content: readFileSync(absolutePath) };
}

function writeObject(
  root: string,
  { mode, path: filePath, content }: SetIndexOperation,
  env: NodeJS.ProcessEnv,
): string {
  if (mode === GITLINK_MODE) return content.toString("utf8");
  const filter = mode === "120000" ? [] : ["--path", filePath];
  return gitText(root, ["hash-object", "-w", ...filter, "--stdin"], { env, input: content });
}

/** Whether Git would store this content as the blob HEAD has at the path. */
export function matchesHeadBlob(root: string, filePath: string, content: Buffer): boolean {
  return (
    gitText(root, ["hash-object", "--path", filePath, "--stdin"], { input: content }) ===
    gitText(root, ["rev-parse", `HEAD:${filePath}`])
  );
}

function buildTreeFromOperations(
  root: string,
  operations: IndexOperation[],
  env: NodeJS.ProcessEnv,
): string {
  gitBuffer(root, ["read-tree", "HEAD"], { env });
  // Remove first so that a path both removed and set ends up set.
  for (const operation of operations) {
    if (operation.kind !== "remove") continue;
    gitBuffer(root, ["update-index", "--force-remove", "--", operation.path], { env });
  }
  for (const operation of operations) {
    if (operation.kind !== "set") continue;
    const objectId = writeObject(root, operation, env);
    gitBuffer(
      root,
      ["update-index", "--add", "--cacheinfo", operation.mode, objectId, operation.path],
      { env },
    );
  }
  return gitText(root, ["write-tree"], { env });
}

/** Undoes user configuration that would make a patch `git apply` cannot read. */
const PORTABLE_DIFF_OPTIONS = [
  "--no-ext-diff",
  "--no-textconv",
  "--src-prefix=a/",
  "--dst-prefix=b/",
  "--unified=3",
  "--submodule=short",
  "--ignore-submodules=none",
];

function diffTrees(
  root: string,
  fromTreeId: string,
  toTreeId: string,
  env: NodeJS.ProcessEnv,
): Buffer {
  return gitBuffer(
    root,
    [
      "diff",
      "--binary",
      "--full-index",
      "--find-renames",
      "--no-color",
      ...PORTABLE_DIFF_OPTIONS,
      fromTreeId,
      toTreeId,
      "--",
    ],
    { env },
  );
}

export function buildSequentialPatches(
  root: string,
  operationsA: IndexOperation[],
  finalOperations: IndexOperation[],
): { a: BuiltPatch; b: BuiltPatch } {
  const temporaryDirectory = mkdtempSync(path.join(tmpdir(), "split-commit-index-"));
  const env = temporaryIndexEnvironment(root, temporaryDirectory);
  try {
    const baseTreeId = headTree(root);
    const treeA = buildTreeFromOperations(root, operationsA, env);
    const finalTree = buildTreeFromOperations(root, finalOperations, env);
    return {
      a: { patch: diffTrees(root, baseTreeId, treeA, env), treeId: treeA },
      b: { patch: diffTrees(root, treeA, finalTree, env), treeId: finalTree },
    };
  } finally {
    rmSync(temporaryDirectory, { recursive: true, force: true });
  }
}

function currentIndexIsClean(root: string): boolean {
  const result = spawnSync("git", ["diff", "--cached", "--quiet", "HEAD", "--"], {
    cwd: root,
    stdio: "pipe",
  });
  if (result.status === 0) return true;
  if (result.status === 1) return false;
  throw new Error(`Could not inspect Git index: ${result.stderr.toString().trim()}`);
}

export function assertCleanIndex(root: string): void {
  if (!currentIndexIsClean(root)) {
    throw new Error(
      "Git index already contains staged changes; commit or unstage them before split-commit staging",
    );
  }
}

export function stageBuiltPatch(
  root: string,
  baseCommit: string,
  built: BuiltPatch,
): void {
  if (headCommit(root) !== baseCommit) {
    throw new Error("HEAD changed after analysis; rerun split-commit");
  }
  assertCleanIndex(root);
  if (built.patch.length === 0) return;

  const apply = [
    "apply",
    "--cached",
    "--binary",
    "--whitespace=nowarn",
    "--no-ignore-whitespace",
  ];
  gitBuffer(root, [...apply, "--check", "-"], { input: built.patch });
  gitBuffer(root, [...apply, "-"], { input: built.patch });
  const actualTree = gitText(root, ["write-tree"]);
  if (actualTree !== built.treeId) {
    // The command started from a clean index, so HEAD is the exact safe restore point.
    gitBuffer(root, ["read-tree", "HEAD"]);
    throw new Error("Staged tree verification failed; the original clean index was restored");
  }
}
