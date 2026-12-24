import { readdirSync, statSync } from "node:fs";
import path from "node:path";
import { serverFS, type FileSystemCallbacks, type FileSystemEntries } from "typescript/fs";
import type { WorkingTreeChange } from "../types.js";

export function isFile(filePath: string): boolean {
  return statSync(filePath, { throwIfNoEntry: false })?.isFile() ?? false;
}

function readEntries(directory: string): Required<FileSystemEntries> {
  const files: string[] = [];
  const directories: string[] = [];
  const symlinks: string[] = [];
  try {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const isLink = entry.isSymbolicLink();
      const target = isLink
        ? statSync(path.join(directory, entry.name), { throwIfNoEntry: false })
        : entry;
      if (target?.isFile()) files.push(entry.name);
      else if (target?.isDirectory()) directories.push(entry.name);
      else continue;
      if (isLink) symlinks.push(entry.name);
    }
  } catch {
    // Missing and unreadable directories have no accessible entries.
  }
  return { files, directories, symlinks };
}

/** Presents HEAD to the compiler by layering changed paths over the working tree. */
export function createHeadOverlay(
  root: string,
  changes: WorkingTreeChange[],
): FileSystemCallbacks & { hasFile(filePath: string): boolean } {
  const oldFiles = new Map<string, string>();
  const hidden = new Set<string>();
  /** Child names HEAD has in each directory that leads to a changed file. */
  const oldEntries = new Map<string, { files: Set<string>; directories: Set<string> }>();

  const entriesOf = (directory: string) => {
    const existing = oldEntries.get(directory);
    if (existing) return existing;
    const created = { files: new Set<string>(), directories: new Set<string>() };
    oldEntries.set(directory, created);
    if (directory !== root) {
      entriesOf(path.dirname(directory)).directories.add(path.basename(directory));
    }
    return created;
  };

  for (const change of changes) {
    if (change.oldPath && change.oldContent !== undefined) {
      const filePath = path.resolve(root, change.oldPath);
      oldFiles.set(filePath, change.oldContent);
      entriesOf(path.dirname(filePath)).files.add(path.basename(filePath));
    }
    if ((change.status === "added" || change.status === "renamed") && change.newPath) {
      hidden.add(path.resolve(root, change.newPath));
    }
  }
  // A path can be both, such as when two files swap names; HEAD's content wins.
  for (const filePath of oldFiles.keys()) hidden.delete(filePath);

  return {
    hasFile: (filePath) =>
      oldFiles.has(filePath) || (!hidden.has(filePath) && isFile(filePath)),
    fileExists(fileName) {
      const filePath = path.resolve(fileName);
      if (oldFiles.has(filePath)) return true;
      return hidden.has(filePath) ? false : serverFS.useOS;
    },
    readFile(fileName) {
      const filePath = path.resolve(fileName);
      const content = oldFiles.get(filePath);
      // The compiler rejects the lone surrogates that stand for non-UTF-8 bytes.
      if (content !== undefined) return content.replace(/\p{Surrogate}/gu, "\uFFFD");
      return hidden.has(filePath) ? undefined : serverFS.useOS;
    },
    directoryExists: (directoryName) =>
      oldEntries.has(path.resolve(directoryName)) ? true : serverFS.useOS,
    getAccessibleEntries(directoryName) {
      const directory = path.resolve(directoryName);
      const current = readEntries(directory);
      const old = oldEntries.get(directory);
      return {
        files: [
          ...new Set([
            ...current.files.filter((name) => !hidden.has(path.join(directory, name))),
            ...(old?.files ?? []),
          ]),
        ],
        directories: [...new Set([...current.directories, ...(old?.directories ?? [])])],
        symlinks: current.symlinks,
      };
    },
    realpath: serverFS.useOS,
    stat: serverFS.useOS,
    writeFile: serverFS.error,
    removeFile: serverFS.error,
  };
}
