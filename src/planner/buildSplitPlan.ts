import { createHash } from "node:crypto";
import { analyzeRepositoryDetailed } from "../classifier/classify.js";
import type { ModuleUpdateAnalysis } from "../classifier/importPathUpdate.js";
import { applyModuleEdits, revertModuleEdits } from "../classifier/moduleEdits.js";
import { headCommit, headTree } from "../git/runGit.js";
import { encodeText } from "../git/sourceText.js";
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
import type {
  AmbiguousReviewResult,
  Classification,
  WorkingTreeChange,
} from "../types.js";
import type { PatchMetadata, SplitPlan } from "./types.js";

/** The A side of a modified source file, or null when all of it belongs to B. */
function modifiedSourceForA(
  change: WorkingTreeChange,
  analysis: ModuleUpdateAnalysis,
  review: AmbiguousReviewResult | undefined,
): IndexOperation | null {
  const isForA = (classification: Classification) =>
    reviewedDestination(classification, review) === "A";
  const ambiguousForA = analysis.ambiguousEdits.filter((edit) => isForA(edit.classification));
  const set = (mode: string | undefined, content: string): IndexOperation => ({
    kind: "set",
    path: change.newPath!,
    mode: mode ?? "100644",
    content: encodeText(content),
  });

  if (
    analysis.hasBehavioralRemainder ||
    (analysis.formatting && isForA(analysis.formatting))
  ) {
    const editsForB = [
      ...analysis.mechanicalEdits,
      ...analysis.ambiguousEdits.filter((edit) => !isForA(edit.classification)),
    ];
    return set(
      change.newMode ?? change.oldMode,
      revertModuleEdits(change.newContent!, editsForB),
    );
  }
  if (ambiguousForA.length === 0) return null;
  return set(change.oldMode, applyModuleEdits(change.oldContent!, ambiguousForA));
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
    if (moduleAnalysis) {
      const operation = modifiedSourceForA(change, moduleAnalysis, aiReview);
      if (operation) operationsA.push(operation);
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
