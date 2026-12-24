import type {
  AnalysisReport,
  Classification,
  ConfirmedMove,
  WorkingTreeChange,
} from "../types.js";
import { collectChanges } from "../git/collectChanges.js";
import { detectRenames } from "../git/detectRenames.js";
import { toPosixPath } from "../paths.js";
import { isSourcePath } from "../ts/astNormalizer.js";
import { withProject, type ProjectContext } from "../ts/projectLoader.js";
import { classifyFileMove } from "./fileMove.js";
import { analyzeModuleUpdates, type ModuleUpdateAnalysis } from "./importPathUpdate.js";

function displayPath(change: WorkingTreeChange): string {
  if (change.status === "renamed") {
    return `${change.oldPath} → ${change.newPath}`;
  }
  return toPosixPath(change.newPath ?? change.oldPath ?? "unknown");
}

function behavioral(
  change: WorkingTreeChange,
  kind: Classification["kind"],
  reason: string,
  details?: string[],
): Classification {
  return {
    side: "behavioral",
    kind,
    path: displayPath(change),
    reason,
    ...(details ? { details } : {}),
    confidence: "none",
  };
}

function changesInMoves(
  changes: WorkingTreeChange[],
  moves: ConfirmedMove[],
): Set<WorkingTreeChange> {
  const oldPaths = new Set(moves.map((move) => move.oldPath));
  const newPaths = new Set(moves.map((move) => move.newPath));
  return new Set(
    changes.filter(
      ({ oldPath, newPath }) =>
        (oldPath !== undefined && oldPaths.has(toPosixPath(oldPath))) ||
        (newPath !== undefined && newPaths.has(toPosixPath(newPath))),
    ),
  );
}

export interface DetailedAnalysis {
  root: string;
  changes: WorkingTreeChange[];
  /** Changes that are an endpoint of a proven file move. */
  movedChanges: Set<WorkingTreeChange>;
  moduleAnalyses: Map<WorkingTreeChange, ModuleUpdateAnalysis>;
  report: AnalysisReport;
}

export function analyzeRepositoryDetailed(cwd = process.cwd()): DetailedAnalysis {
  const { root, changes } = collectChanges(cwd);
  return withProject(root, changes, (project) => classifyChanges(root, changes, project));
}

function classifyChanges(
  root: string,
  changes: WorkingTreeChange[],
  project: ProjectContext,
): DetailedAnalysis {
  const { confirmed: moves, rejected } = detectRenames(root, changes, project);
  const mechanical = moves.map(classifyFileMove);
  const behavioralChanges: Classification[] = [];
  const ambiguous: Classification[] = [];
  const moduleAnalyses = new Map<WorkingTreeChange, ModuleUpdateAnalysis>();

  const movedChanges = changesInMoves(changes, moves);

  for (const change of changes) {
    if (movedChanges.has(change)) continue;

    const candidatePath = change.newPath ?? change.oldPath;
    if (!candidatePath || !isSourcePath(candidatePath)) {
      behavioralChanges.push(
        behavioral(
          change,
          "non-source-change",
          "Phase 1 only certifies TypeScript/JavaScript structural changes",
        ),
      );
      continue;
    }

    if (
      change.status === "modified" &&
      change.oldContent !== undefined &&
      change.newContent !== undefined
    ) {
      const moduleAnalysis = analyzeModuleUpdates(
        root,
        candidatePath,
        change.oldContent,
        change.newContent,
        project,
        moves,
      );
      moduleAnalyses.set(change, moduleAnalysis);
      mechanical.push(...moduleAnalysis.mechanical);
      ambiguous.push(...moduleAnalysis.ambiguous);

      if (moduleAnalysis.hasBehavioralRemainder) {
        behavioralChanges.push(
          behavioral(
            change,
            "source-modification",
            "Normalized AST or comment content changed beyond recognized module-path updates",
            [
              "This may affect control flow, data flow, API shape, side effects, or tool directives",
              "Conservative policy assigns the complete unproven remainder to commit A",
            ],
          ),
        );
      } else if (
        moduleAnalysis.mechanical.length === 0 &&
        moduleAnalysis.ambiguous.length === 0
      ) {
        ambiguous.push({
          side: "ambiguous",
          kind: "unsupported-formatting",
          path: displayPath(change),
          reason: "AST and comments are unchanged, but standalone formatting certification is deferred",
          details: ["Ambiguous changes are assigned to commit A by default"],
          confidence: "none",
        });
      }
      continue;
    }

    if (change.status === "added") {
      behavioralChanges.push(
        behavioral(change, "source-addition", "New source has no proven predecessor"),
      );
    } else if (change.status === "deleted") {
      behavioralChanges.push(
        behavioral(change, "source-deletion", "Deleted source has no proven successor"),
      );
    } else {
      behavioralChanges.push(
        behavioral(
          change,
          "source-modification",
          rejected.get(change) ??
            "Rename/move candidate failed conservative structural validation",
        ),
      );
    }
  }

  return {
    root,
    changes,
    movedChanges,
    moduleAnalyses,
    report: { root, mechanical, behavioral: behavioralChanges, ambiguous },
  };
}

export function analyzeRepository(cwd = process.cwd()): AnalysisReport {
  return analyzeRepositoryDetailed(cwd).report;
}
