import path from "node:path";
import ts from "typescript";
import type { ConfirmedMove } from "../types.js";
import { toPosixPath } from "../paths.js";
import type { ProjectContext, ProjectSnapshot } from "./projectLoader.js";

export interface ResolutionPair {
  oldTarget: string | null;
  newTarget: string | null;
  equivalent: boolean;
}

function resolveModule(
  { compilerOptions, host }: ProjectSnapshot,
  specifier: string,
  containingFile: string,
): string | null {
  const { resolvedModule } = ts.resolveModuleName(
    specifier,
    containingFile,
    compilerOptions,
    host,
  );
  return resolvedModule ? path.resolve(resolvedModule.resolvedFileName) : null;
}

export function compareResolutions(
  project: ProjectContext,
  oldSpecifier: string,
  oldContainingFile: string,
  newSpecifier: string,
  newContainingFile: string,
  moves: ConfirmedMove[],
): ResolutionPair {
  const oldTarget = resolveModule(project.old, oldSpecifier, oldContainingFile);
  const newTarget = resolveModule(project.new, newSpecifier, newContainingFile);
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
