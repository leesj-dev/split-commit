import path from "node:path";
import { toPosixPath } from "../paths.js";
import type { Classification, ConfirmedMove } from "../types.js";
import {
  extractStaticModuleReferences,
  semanticFingerprint,
  type StaticModuleReference,
} from "../ts/astNormalizer.js";
import { compareResolutions, displayTarget } from "../ts/moduleResolver.js";
import type { ProjectContext } from "../ts/projectLoader.js";
import type { ModuleSpecifierEdit } from "./moduleEdits.js";

interface PairedReference {
  oldReference: StaticModuleReference;
  newReference: StaticModuleReference;
}

export interface ModuleUpdateAnalysis {
  mechanical: Classification[];
  ambiguous: Classification[];
  mechanicalEdits: ModuleSpecifierEdit[];
  ambiguousEdits: AmbiguousModuleSpecifierEdit[];
  /** Syntax or comments differ beyond the paired module specifiers. */
  hasBehavioralRemainder: boolean;
  /** Set when only formatting or the file mode differs beyond the edits. */
  formatting?: Classification;
}

export interface AmbiguousModuleSpecifierEdit extends ModuleSpecifierEdit {
  classification: Classification;
}

function moduleSpecifierEdit(
  oldReference: StaticModuleReference,
  newReference: StaticModuleReference,
): ModuleSpecifierEdit {
  return {
    oldStart: oldReference.specifierStart,
    oldEnd: oldReference.specifierEnd,
    oldRaw: oldReference.rawSpecifier,
    newStart: newReference.specifierStart,
    newEnd: newReference.specifierEnd,
    newRaw: newReference.rawSpecifier,
  };
}

function groupByStructure(
  references: StaticModuleReference[],
): Map<string, StaticModuleReference[]> {
  const groups = new Map<string, StaticModuleReference[]>();
  for (const reference of references) {
    const key = `${reference.kind}\u0000${reference.structuralKey}`;
    groups.set(key, [...(groups.get(key) ?? []), reference]);
  }
  return groups;
}

function pairChangedReferences(
  oldReferences: StaticModuleReference[],
  newReferences: StaticModuleReference[],
): PairedReference[] {
  const newGroups = groupByStructure(newReferences);
  const pairs: PairedReference[] = [];
  for (const [key, oldMatches] of groupByStructure(oldReferences)) {
    const newMatches = newGroups.get(key) ?? [];
    if (oldMatches.length !== 1 || newMatches.length !== 1) continue;
    const oldReference = oldMatches[0]!;
    const newReference = newMatches[0]!;
    if (oldReference.specifier !== newReference.specifier) {
      pairs.push({ oldReference, newReference });
    }
  }
  return pairs;
}

function classificationKind(
  filePath: string,
  reference: StaticModuleReference,
): "import-path-update" | "export-path-update" | "barrel-update" {
  if (reference.kind === "import") return "import-path-update";
  if (/^index\.[cm]?[jt]sx?$/.test(path.basename(filePath))) return "barrel-update";
  return "export-path-update";
}

export function analyzeModuleUpdates(
  root: string,
  filePath: string,
  oldContent: string,
  newContent: string,
  project: ProjectContext,
  moves: ConfirmedMove[],
): ModuleUpdateAnalysis {
  const pairs = pairChangedReferences(
    extractStaticModuleReferences(project.parser, filePath, oldContent),
    extractStaticModuleReferences(project.parser, filePath, newContent),
  );
  const displayPath = toPosixPath(filePath);
  const containingFile = path.resolve(root, filePath);
  const mechanical: Classification[] = [];
  const ambiguous: Classification[] = [];
  const mechanicalEdits: ModuleSpecifierEdit[] = [];
  const ambiguousEdits: AmbiguousModuleSpecifierEdit[] = [];
  const oldReplacements = new Map<number, string>();
  const newReplacements = new Map<number, string>();

  pairs.forEach(({ oldReference, newReference }, index) => {
    const marker = `<paired-module-${index}>`;
    oldReplacements.set(oldReference.specifierStart, marker);
    newReplacements.set(newReference.specifierStart, marker);

    const edit = moduleSpecifierEdit(oldReference, newReference);
    const addAmbiguous = (
      kind: Classification["kind"],
      reason: string,
      details: string[],
    ): void => {
      const classification: Classification = {
        side: "ambiguous",
        kind,
        path: displayPath,
        line: newReference.line,
        reason,
        details: [...details, "Ambiguous changes are assigned to commit A by default"],
        confidence: "none",
      };
      ambiguous.push(classification);
      ambiguousEdits.push({ ...edit, classification });
    };

    if (oldReference.sideEffectOnly || newReference.sideEffectOnly) {
      addAmbiguous(
        "unsafe-module-update",
        "Side-effect-only import updates are not certified as mechanical",
        [
          `${JSON.stringify(oldReference.specifier)} → ${JSON.stringify(newReference.specifier)}`,
          "Module initialization ordering can be observable",
        ],
      );
      return;
    }

    const resolution = compareResolutions(
      project,
      oldReference.specifier,
      containingFile,
      newReference.specifier,
      containingFile,
      moves,
    );
    const resolutionDetails = [
      `old ${JSON.stringify(oldReference.specifier)} → ${displayTarget(root, resolution.oldTarget)}`,
      `new ${JSON.stringify(newReference.specifier)} → ${displayTarget(root, resolution.newTarget)}`,
    ];
    if (!resolution.equivalent) {
      addAmbiguous(
        "unresolved-module-update",
        "Old and new module specifiers do not resolve to a proven-identical target",
        resolutionDetails,
      );
      return;
    }

    mechanicalEdits.push(edit);
    mechanical.push({
      side: "mechanical",
      kind: classificationKind(filePath, newReference),
      path: displayPath,
      line: newReference.line,
      reason: "Both specifiers resolve to the same module identity or a proven file move",
      details: resolutionDetails,
      confidence: "high",
    });
  });

  return {
    mechanical,
    ambiguous,
    mechanicalEdits,
    ambiguousEdits,
    hasBehavioralRemainder:
      semanticFingerprint(project.parser, filePath, oldContent, oldReplacements) !==
      semanticFingerprint(project.parser, filePath, newContent, newReplacements),
  };
}
