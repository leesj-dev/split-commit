import path from "node:path";
import type { ConfirmedMove } from "../types.js";
import { toPosixPath } from "../paths.js";
import type { ProjectContext } from "./projectLoader.js";

export interface ResolutionPair {
  oldTarget: string | null;
  newTarget: string | null;
  equivalent: boolean;
}

export function compareResolutions(
  project: ProjectContext,
  oldSpecifier: string,
  oldContainingFile: string,
  newSpecifier: string,
  newContainingFile: string,
  moves: ConfirmedMove[],
): ResolutionPair {
  const oldTarget = project.resolveOld(oldSpecifier, oldContainingFile);
  const newTarget = project.resolveNew(newSpecifier, newContainingFile);
  if (!oldTarget || !newTarget) return { oldTarget, newTarget, equivalent: false };
  if (oldTarget === newTarget) return { oldTarget, newTarget, equivalent: true };

  const equivalent = moves.some(
    (move) =>
      move.oldAbsolutePath === oldTarget &&
      move.newAbsolutePath === newTarget,
  );
  return { oldTarget, newTarget, equivalent };
}

export function displayTarget(root: string, target: string | null): string {
  if (!target) return "unresolved";
  const relative = path.relative(root, target);
  return relative.startsWith("..") ? target : toPosixPath(relative);
}
