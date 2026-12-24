import path from "node:path";
import { toPosixPath } from "../paths.js";
import type { ConfirmedMove, WorkingTreeChange } from "../types.js";
import {
  extractStaticModuleReferences,
  findPathSensitiveConstructs,
  isSourcePath,
  semanticFingerprint,
  type StaticModuleReference,
} from "../ts/astNormalizer.js";
import { compareResolutions, displayTarget } from "../ts/moduleResolver.js";
import type { API } from "typescript/sync";
import type { ProjectContext } from "../ts/projectLoader.js";

/** One side of a possible move: a source file removed from or added to the tree. */
interface Endpoint {
  path: string;
  content: string;
  mode: string | undefined;
  fingerprint: string;
}

interface MoveCandidate {
  /** Git's own rename record, or null when the pair was matched by content. */
  sourceChange: WorkingTreeChange | null;
  old: Endpoint;
  new: Endpoint;
}

interface ReferencedCandidate extends MoveCandidate {
  references: { old: StaticModuleReference; new: StaticModuleReference }[];
}

function endpoint(
  parser: API,
  filePath: string | undefined,
  content: string | undefined,
  mode: string | undefined,
): Endpoint | null {
  if (!filePath || content === undefined || !isSourcePath(filePath)) return null;
  const fingerprint = semanticFingerprint(parser, filePath, content, "all");
  return { path: filePath, content, mode, fingerprint };
}

function oldEndpoint(parser: API, change: WorkingTreeChange): Endpoint | null {
  return endpoint(parser, change.oldPath, change.oldContent, change.oldMode);
}

function newEndpoint(parser: API, change: WorkingTreeChange): Endpoint | null {
  return endpoint(parser, change.newPath, change.newContent, change.newMode);
}

function groupByFingerprint(endpoints: Endpoint[]): Map<string, Endpoint[]> {
  const groups = new Map<string, Endpoint[]>();
  for (const item of endpoints) {
    groups.set(item.fingerprint, [...(groups.get(item.fingerprint) ?? []), item]);
  }
  return groups;
}

function structuralFailure(candidate: MoveCandidate): string | null {
  const { old: before, new: after } = candidate;
  if (before.mode === "120000" || after.mode === "120000") {
    return "Symbolic-link moves are not certified as mechanical";
  }
  if (before.mode !== after.mode) return "File mode changed during the rename";
  if (path.extname(before.path).toLowerCase() !== path.extname(after.path).toLowerCase()) {
    return "Source extension changed during the rename";
  }
  if (before.fingerprint !== after.fingerprint) {
    return "Git rename candidate was rejected because normalized AST or comments changed";
  }
  return null;
}

function hazardFailure(
  parser: API,
  { old: before, new: after }: MoveCandidate,
): string | null {
  const hazards = new Set([
    ...findPathSensitiveConstructs(parser, before.path, before.content),
    ...findPathSensitiveConstructs(parser, after.path, after.content),
  ]);
  return hazards.size > 0
    ? `Path-sensitive construct prevents move proof: ${[...hazards].join(", ")}`
    : null;
}

function pairReferences(
  parser: API,
  candidate: MoveCandidate,
): ReferencedCandidate["references"] | string {
  const before = extractStaticModuleReferences(parser, candidate.old.path, candidate.old.content);
  const after = extractStaticModuleReferences(parser, candidate.new.path, candidate.new.content);
  if (before.length !== after.length) return "Static module reference count changed";
  const references = before.map((reference, index) => ({
    old: reference,
    new: after[index]!,
  }));
  for (const pair of references) {
    if (
      pair.old.kind !== pair.new.kind ||
      pair.old.structuralKey !== pair.new.structuralKey
    ) {
      return "Import/export structure changed during the move";
    }
    if (pair.old.sideEffectOnly || pair.new.sideEffectOnly) {
      return "Side-effect-only imports are not certified as mechanical";
    }
  }
  return references;
}

export function detectRenames(
  root: string,
  changes: WorkingTreeChange[],
  project: ProjectContext,
): { confirmed: ConfirmedMove[]; rejected: Map<WorkingTreeChange, string> } {
  const rejected = new Map<WorkingTreeChange, string>();
  const reject = (candidate: MoveCandidate, reason: string): void => {
    if (candidate.sourceChange) rejected.set(candidate.sourceChange, reason);
  };

  const candidates: MoveCandidate[] = [];
  const deletions: Endpoint[] = [];
  const additions: Endpoint[] = [];
  const renamedFrom: Endpoint[] = [];
  const renamedTo: Endpoint[] = [];
  for (const change of changes) {
    if (change.status === "modified") continue;
    const before = change.status === "added" ? null : oldEndpoint(project.parser, change);
    const after = change.status === "deleted" ? null : newEndpoint(project.parser, change);
    if (change.status === "deleted" && before) deletions.push(before);
    if (change.status === "added" && after) additions.push(after);
    if (change.status !== "renamed") continue;
    if (!isSourcePath(change.oldPath!) || !isSourcePath(change.newPath!)) continue;
    if (before) renamedFrom.push(before);
    if (after) renamedTo.push(after);
    if (before?.mode && after?.mode) {
      candidates.push({ sourceChange: change, old: before, new: after });
    } else {
      rejected.set(change, "Git reported a rename, but one side could not be read");
    }
  }

  const additionsByFingerprint = groupByFingerprint(additions);
  for (const [fingerprint, oldMatches] of groupByFingerprint(deletions)) {
    const newMatches = additionsByFingerprint.get(fingerprint) ?? [];
    if (oldMatches.length !== 1 || newMatches.length !== 1) continue;
    const before = oldMatches[0]!;
    const after = newMatches[0]!;
    if (before.mode && after.mode) {
      candidates.push({ sourceChange: null, old: before, new: after });
    }
  }

  // A Git rename hint does not prove identity when multiple changed files have
  // the same normalized content. Count every changed endpoint, even those Git
  // did not pair, and reject non-unique matches.
  const allOld = groupByFingerprint([...deletions, ...renamedFrom]);
  const allNew = groupByFingerprint([...additions, ...renamedTo]);
  let active: ReferencedCandidate[] = [];
  for (const candidate of candidates) {
    const { fingerprint } = candidate.old;
    const isUnique =
      allOld.get(fingerprint)?.length === 1 && allNew.get(fingerprint)?.length === 1;
    const failure =
      structuralFailure(candidate) ??
      (isUnique
        ? hazardFailure(project.parser, candidate)
        : "Normalized content has multiple changed predecessors or successors");
    const references = failure ?? pairReferences(project.parser, candidate);
    if (typeof references === "string") reject(candidate, references);
    else active.push({ ...candidate, references });
  }

  const toMove = ({ old: before, new: after }: MoveCandidate): ConfirmedMove => ({
    oldPath: toPosixPath(before.path),
    newPath: toPosixPath(after.path),
    oldAbsolutePath: path.resolve(root, before.path),
    newAbsolutePath: path.resolve(root, after.path),
    reason: "Normalized AST and comments are identical after module-path canonicalization",
    details: [],
  });

  // Resolve dependency evidence to a fixed point. If candidate X only resolves
  // through candidate Y and Y is rejected, X is rejected on the next pass too.
  for (;;) {
    const moves = active.map(toMove);
    const confirmed: ConfirmedMove[] = [];
    const next: ReferencedCandidate[] = [];
    active.forEach((candidate, index) => {
      const move = moves[index]!;
      const details = [
        "Every static import/export resolves to the same module identity across snapshots",
      ];
      for (const { old: before, new: after } of candidate.references) {
        const resolution = compareResolutions(
          project,
          before.specifier,
          move.oldAbsolutePath,
          after.specifier,
          move.newAbsolutePath,
          moves,
        );
        if (!resolution.equivalent) {
          reject(
            candidate,
            `Module reference ${JSON.stringify(before.specifier)} → ${JSON.stringify(after.specifier)} did not resolve to the same proven module identity`,
          );
          return;
        }
        details.push(
          `${before.specifier} (${displayTarget(root, resolution.oldTarget)}) → ${after.specifier} (${displayTarget(root, resolution.newTarget)})`,
        );
      }
      next.push(candidate);
      confirmed.push({ ...move, details });
    });
    if (next.length === active.length) return { confirmed, rejected };
    active = next;
  }
}
