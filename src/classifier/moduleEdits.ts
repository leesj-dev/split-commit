export interface ModuleSpecifierEdit {
  oldStart: number;
  oldEnd: number;
  oldRaw: string;
  newStart: number;
  newEnd: number;
  newRaw: string;
}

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

/** Makes the edits in HEAD's content. */
export function applyModuleEdits(oldContent: string, edits: ModuleSpecifierEdit[]): string {
  return replaceRanges(
    oldContent,
    edits.map((edit) => ({
      start: edit.oldStart,
      end: edit.oldEnd,
      expected: edit.oldRaw,
      replacement: edit.newRaw,
    })),
  );
}

/** Undoes the edits in the working tree's content. */
export function revertModuleEdits(newContent: string, edits: ModuleSpecifierEdit[]): string {
  return replaceRanges(
    newContent,
    edits.map((edit) => ({
      start: edit.newStart,
      end: edit.newEnd,
      expected: edit.newRaw,
      replacement: edit.oldRaw,
    })),
  );
}
