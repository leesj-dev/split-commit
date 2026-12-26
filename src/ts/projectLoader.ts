import path from "node:path";
import {
  API,
  DiagnosticCategory,
  flattenDiagnosticMessage,
  JsxEmit,
  ModuleKind,
  ModuleResolutionKind,
  type CompilerOptions,
} from "typescript/sync";
import type { WorkingTreeChange } from "../types.js";
import { createHeadOverlay, isFile } from "./headOverlay.js";

export type ResolveModule = (specifier: string, containingFile: string) => string | null;

/** Compiler sessions for HEAD and the working tree. */
export interface ProjectContext {
  /** Parses source text; does not depend on either tree. */
  parser: API;
  resolveOld: ResolveModule;
  resolveNew: ResolveModule;
}

const DEFAULT_COMPILER_OPTIONS: CompilerOptions = {
  allowJs: true,
  jsx: JsxEmit.Preserve,
  module: ModuleKind.ESNext,
  moduleResolution: ModuleResolutionKind.Bundler,
};

function findConfigPath(
  root: string,
  fileExists: (filePath: string) => boolean,
): string | null {
  for (let directory = root; ; directory = path.dirname(directory)) {
    const candidate = path.join(directory, "tsconfig.json");
    if (fileExists(candidate)) return candidate;
    if (directory === path.dirname(directory)) return null;
  }
}

/**
 * TypeScript 7 dropped `baseUrl`, which bare specifiers and `paths` targets used
 * to be relative to. Express it as equivalent `paths` so those projects keep
 * resolving.
 */
function withBaseUrlPaths(options: CompilerOptions): CompilerOptions {
  const { baseUrl } = options as { baseUrl?: unknown };
  if (typeof baseUrl !== "string") return options;
  const paths = Object.entries(options.paths ?? {}).map(([pattern, targets]) => [
    pattern,
    targets.map((target) => path.resolve(baseUrl, target)),
  ]);
  return { ...options, paths: { "*": [`${baseUrl}/*`], ...Object.fromEntries(paths) } };
}

function loadCompilerOptions(
  api: API,
  configPath: string | null,
  fileExists: (filePath: string) => boolean,
): CompilerOptions {
  if (!configPath || !fileExists(configPath)) return DEFAULT_COMPILER_OPTIONS;
  const { error } = api.readConfigFile(configPath);
  if (error) throw new Error(flattenDiagnosticMessage(error, "\n"));
  const { options, errors } = api.parseConfigFile(configPath);
  const messages = errors
    .filter((diagnostic) => diagnostic.category === DiagnosticCategory.Error)
    .map((diagnostic) => flattenDiagnosticMessage(diagnostic, "\n"));
  if (messages.length > 0) throw new Error(messages.join("\n"));
  return withBaseUrlPaths(options);
}

function moduleResolver(api: API, options: CompilerOptions): ResolveModule {
  const resolver = api.createModuleResolver(options);
  return (specifier, containingFile) => {
    const { resolvedModule } = resolver.resolveModuleName(
      specifier,
      path.dirname(containingFile),
    );
    return resolvedModule ? path.resolve(resolvedModule.resolvedFileName) : null;
  };
}

/** Runs `use` with compiler processes that are shut down when it returns. */
export function withProject<T>(
  root: string,
  changes: WorkingTreeChange[],
  use: (project: ProjectContext) => T,
): T {
  const overlay = createHeadOverlay(root, changes);
  const { hasFile, ...fs } = overlay;
  const newApi = new API({ cwd: root });
  const oldApi = new API({ cwd: root, fs });
  try {
    const configPath = findConfigPath(root, isFile) ?? findConfigPath(root, hasFile);
    return use({
      parser: newApi,
      resolveOld: moduleResolver(oldApi, loadCompilerOptions(oldApi, configPath, hasFile)),
      resolveNew: moduleResolver(newApi, loadCompilerOptions(newApi, configPath, isFile)),
    });
  } finally {
    oldApi.close();
    newApi.close();
  }
}
