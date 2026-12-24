import { existsSync } from "node:fs";
import path from "node:path";
import ts from "typescript";
import type { WorkingTreeChange } from "../types.js";

export interface ProjectSnapshot {
  compilerOptions: ts.CompilerOptions;
  host: ts.ModuleResolutionHost;
}

export interface ProjectContext {
  old: ProjectSnapshot;
  new: ProjectSnapshot;
}

function makeOldHost(
  root: string,
  changes: WorkingTreeChange[],
): ts.ModuleResolutionHost & ts.ParseConfigHost {
  const oldFiles = new Map<string, string>();
  const hiddenFromOldTree = new Set<string>();

  for (const change of changes) {
    if (change.oldPath && change.oldContent !== undefined) {
      oldFiles.set(path.resolve(root, change.oldPath), change.oldContent);
    }
    if ((change.status === "added" || change.status === "renamed") && change.newPath) {
      hiddenFromOldTree.add(path.resolve(root, change.newPath));
    }
  }

  return {
    fileExists(fileName) {
      const resolved = path.resolve(fileName);
      if (oldFiles.has(resolved)) return true;
      if (hiddenFromOldTree.has(resolved)) return false;
      return ts.sys.fileExists(resolved);
    },
    readFile(fileName) {
      const resolved = path.resolve(fileName);
      if (oldFiles.has(resolved)) return oldFiles.get(resolved);
      if (hiddenFromOldTree.has(resolved)) return undefined;
      return ts.sys.readFile(resolved);
    },
    directoryExists(directoryName) {
      const resolved = path.resolve(directoryName);
      if ([...oldFiles.keys()].some((fileName) => fileName.startsWith(`${resolved}${path.sep}`))) {
        return true;
      }
      return ts.sys.directoryExists?.(resolved) ?? existsSync(resolved);
    },
    getCurrentDirectory: () => root,
    readDirectory(rootDirectory, extensions, excludes, includes, depth) {
      const current = ts.sys.readDirectory(
        rootDirectory,
        extensions,
        excludes,
        includes,
        depth,
      );
      const visible = new Set(
        current
          .map((fileName) => path.resolve(fileName))
          .filter((fileName) => !hiddenFromOldTree.has(fileName)),
      );
      for (const fileName of oldFiles.keys()) {
        if (fileName.startsWith(`${path.resolve(rootDirectory)}${path.sep}`)) {
          visible.add(fileName);
        }
      }
      return [...visible];
    },
    useCaseSensitiveFileNames: ts.sys.useCaseSensitiveFileNames,
    ...(ts.sys.realpath ? { realpath: ts.sys.realpath } : {}),
    getDirectories: ts.sys.getDirectories,
  };
}

const DEFAULT_COMPILER_OPTIONS: ts.CompilerOptions = {
  allowJs: true,
  jsx: ts.JsxEmit.Preserve,
  module: ts.ModuleKind.ESNext,
  moduleResolution: ts.ModuleResolutionKind.Bundler,
};

function parseCompilerOptions(
  configPath: string | null,
  host: ts.ParseConfigHost,
): ts.CompilerOptions {
  if (!configPath || !host.fileExists(configPath)) return DEFAULT_COMPILER_OPTIONS;
  const loaded = ts.readConfigFile(configPath, host.readFile);
  if (loaded.error) {
    throw new Error(ts.flattenDiagnosticMessageText(loaded.error.messageText, "\n"));
  }
  const parsed = ts.parseJsonConfigFileContent(
    loaded.config,
    host,
    path.dirname(configPath),
  );
  const errors = parsed.errors.filter(
    (diagnostic) => diagnostic.category === ts.DiagnosticCategory.Error,
  );
  if (errors.length > 0) {
    throw new Error(
      errors
        .map((diagnostic) => ts.flattenDiagnosticMessageText(diagnostic.messageText, "\n"))
        .join("\n"),
    );
  }
  return parsed.options;
}

export function loadProject(
  root: string,
  changes: WorkingTreeChange[],
): ProjectContext {
  const oldHost = makeOldHost(root, changes);
  const configPath =
    ts.findConfigFile(root, ts.sys.fileExists, "tsconfig.json") ??
    ts.findConfigFile(root, oldHost.fileExists, "tsconfig.json") ??
    null;
  return {
    old: { compilerOptions: parseCompilerOptions(configPath, oldHost), host: oldHost },
    new: { compilerOptions: parseCompilerOptions(configPath, ts.sys), host: ts.sys },
  };
}
