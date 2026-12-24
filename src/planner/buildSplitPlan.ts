import { createHash } from "node:crypto";
import { analyzeRepositoryDetailed } from "../classifier/classify.js";
import type { ModuleSpecifierEdit } from "../classifier/importPathUpdate.js";
import { headCommit, headTree } from "../git/runGit.js";
import {
  reviewAmbiguous,
  reviewedDestination,
  selectReviewDecisions,
  type AmbiguousReviewerOptions,
} from "../reviewer/aiReviewer.js";
import {
  buildSequentialPatches,
  readWorkingTreeEntry,
  type IndexOperation,
} from "../git/temporaryIndex.js";
import { toPosixPath } from "../paths.js";
import type {
  AmbiguousReviewResult,
  WorkingTreeChange,
} from "../types.js";
import type { PatchMetadata, SplitPlan } from "./types.js";

interface TextReplacement {
  start: number;
  end: number;
  expected: string;
  replacement: string;
}

function replaceRanges(content: string, replacements: TextReplacement[]): string {
  let result = content;
  for (const replacement of [...replacements].sort((left, right) => right.start - left.start)) {
    if (content.slice(replacement.start, replacement.end) !== replacement.expected) {
      throw new Error("Source changed while building a semantic module-path patch");
    }
    result =
      result.slice(0, replacement.start) +
      replacement.replacement +
      result.slice(replacement.end);
  }
  return result;
}

function aContent(newContent: string, edits: ModuleSpecifierEdit[]): Buffer {
  return Buffer.from(
    replaceRanges(
      newContent,
      edits.map((edit) => ({
        start: edit.newStart,
        end: edit.newEnd,
        expected: edit.newRaw,
        replacement: edit.oldRaw,
      })),
    ),
  );
}

function wholeWorkingTreeChange(
  root: string,
  change: WorkingTreeChange,
): IndexOperation[] {
  const operations: IndexOperation[] = [];
  if (change.oldPath && (change.status === "deleted" || change.status === "renamed")) {
    operations.push({ kind: "remove", path: change.oldPath });
  }
  if (change.newPath && change.status !== "deleted") {
    const entry = readWorkingTreeEntry(root, change.newPath);
    operations.push({ kind: "set", path: change.newPath, ...entry });
  }
  return operations;
}

function metadata(
  patch: Buffer,
  baseTreeId: string,
  treeId: string,
): PatchMetadata {
  const text = patch.toString("utf8");
  return {
    bytes: patch.length,
    files: (text.match(/^diff --git /gm) ?? []).length,
    sha256: createHash("sha256").update(patch).digest("hex"),
    baseTreeId,
    treeId,
  };
}

export interface BuildSplitPlanOptions {
  reviewer?: AmbiguousReviewerOptions;
  reuseReview?: AmbiguousReviewResult;
}

export function buildSplitPlan(
  cwd = process.cwd(),
  options: BuildSplitPlanOptions = {},
): SplitPlan {
  const {
    root,
    changes,
    movedChanges,
    moduleAnalyses,
    report: deterministicReport,
  } = analyzeRepositoryDetailed(cwd);
  const aiReview = options.reuseReview
    ? selectReviewDecisions(deterministicReport, options.reuseReview)
    : options.reviewer
      ? reviewAmbiguous(deterministicReport, options.reviewer)
      : undefined;
  const report = aiReview
    ? { ...deterministicReport, aiReview }
    : deterministicReport;
  const operationsA: IndexOperation[] = [];
  const finalOperations: IndexOperation[] = [];

  for (const change of changes) {
    finalOperations.push(...wholeWorkingTreeChange(root, change));
  }

  for (const change of changes) {
    if (movedChanges.has(change)) continue;

    const moduleAnalysis = moduleAnalyses.get(change);
    if (moduleAnalysis && change.newPath && change.newContent !== undefined) {
      const displayPath = toPosixPath(change.newPath);
      const belongsToA =
        moduleAnalysis.hasBehavioralRemainder ||
        report.ambiguous.some(
          (classification) =>
            classification.path === displayPath &&
            reviewedDestination(classification, aiReview) === "A",
        );

      if (belongsToA) {
        operationsA.push({
          kind: "set",
          path: change.newPath,
          mode: change.newMode ?? change.oldMode ?? "100644",
          content: aContent(change.newContent, [
            ...moduleAnalysis.mechanicalEdits,
            ...moduleAnalysis.ambiguousEdits.filter(
              ({ classification }) =>
                reviewedDestination(classification, aiReview) === "B",
            ),
          ]),
        });
      }
      continue;
    }

    operationsA.push(...wholeWorkingTreeChange(root, change));
  }

  const baseCommit = headCommit(root);
  const baseTreeId = headTree(root);
  const { a: builtA, b: builtB } = buildSequentialPatches(
    root,
    operationsA,
    finalOperations,
  );
  return {
    root,
    baseCommit,
    report,
    a: {
      ...builtA,
      metadata: metadata(builtA.patch, baseTreeId, builtA.treeId),
    },
    b: {
      ...builtB,
      metadata: metadata(builtB.patch, builtA.treeId, builtB.treeId),
    },
  };
}
