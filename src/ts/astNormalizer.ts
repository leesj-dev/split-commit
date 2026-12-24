import path from "node:path";
import * as ts from "typescript/ast";
import type { API } from "typescript/sync";

const SOURCE_EXTENSIONS = new Set([
  ".ts",
  ".tsx",
  ".mts",
  ".cts",
  ".js",
  ".jsx",
  ".mjs",
  ".cjs",
]);

export function isSourcePath(filePath: string): boolean {
  return SOURCE_EXTENSIONS.has(path.extname(filePath).toLowerCase());
}

function scriptKindFor(filePath: string): ts.ScriptKind {
  const extension = path.extname(filePath).toLowerCase();
  if (extension === ".tsx") return ts.ScriptKind.TSX;
  if (extension === ".jsx") return ts.ScriptKind.JSX;
  if ([".js", ".mjs", ".cjs"].includes(extension)) return ts.ScriptKind.JS;
  return ts.ScriptKind.TS;
}

function withSource<T>(
  parser: API,
  filePath: string,
  content: string,
  use: (sourceFile: ts.SourceFile) => T,
): T {
  // The compiler drops a leading BOM, which would shift every reported offset.
  const text = content.replace(/^\uFEFF/, " ");
  const lease = parser.createSourceFile(filePath, text, {
    scriptKind: scriptKindFor(filePath),
  });
  try {
    return use(lease.sourceFile);
  } finally {
    lease.dispose();
  }
}

function commentFingerprint(content: string): string {
  const scanner = ts.createScanner(false, ts.LanguageVariant.Standard, content);
  const comments = [ts.getShebang(content) ?? ""];
  for (let token = scanner.scan(); token !== ts.SyntaxKind.EndOfFile; token = scanner.scan()) {
    if (
      token === ts.SyntaxKind.SingleLineCommentTrivia ||
      token === ts.SyntaxKind.MultiLineCommentTrivia ||
      token === ts.SyntaxKind.ConflictMarkerTrivia
    ) {
      comments.push(scanner.getTokenText().replace(/\r\n/g, "\n"));
    }
  }
  return comments.join("\u0000");
}

function hasModuleSpecifier(
  node: ts.Node,
): node is (ts.ImportDeclaration | ts.ExportDeclaration) & {
  moduleSpecifier: ts.StringLiteral;
} {
  return (
    (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
    node.moduleSpecifier !== undefined &&
    ts.isStringLiteral(node.moduleSpecifier)
  );
}

function allModuleSpecifiers(sourceFile: ts.SourceFile): Map<number, string> {
  const replacements = new Map<number, string>();
  const visit = (node: ts.Node): void => {
    if (hasModuleSpecifier(node)) {
      replacements.set(node.moduleSpecifier.getStart(sourceFile), "<specifier>");
    }
    node.forEachChild(visit);
  };
  visit(sourceFile);
  return replacements;
}

/** Serializes a subtree, substituting the nodes that start at the given offsets. */
function syntaxFingerprint(
  sourceFile: ts.SourceFile,
  root: ts.Node,
  moduleReplacements: ReadonlyMap<number, string>,
): string {
  const tokens: string[] = [];
  const visit = (node: ts.Node): void => {
    if (node.kind === ts.SyntaxKind.EndOfFile) return;
    const replacement = moduleReplacements.get(node.getStart(sourceFile));
    if (replacement !== undefined && ts.isStringLiteral(node)) {
      tokens.push(`module:${replacement}`);
      return;
    }

    const children = node.getChildren(sourceFile);
    if (children.length === 0) {
      const hasText =
        ts.isIdentifier(node) ||
        ts.isStringLiteral(node) ||
        ts.isNoSubstitutionTemplateLiteral(node) ||
        ts.isNumericLiteral(node) ||
        ts.isBigIntLiteral(node) ||
        ts.isRegularExpressionLiteral(node);
      tokens.push(hasText ? `${node.kind}:${node.getText(sourceFile)}` : String(node.kind));
      return;
    }
    tokens.push(`(${node.kind}`);
    for (const child of children) visit(child);
    tokens.push(")");
  };
  visit(root);
  return tokens.join("|");
}

/**
 * Fingerprints syntax and comments. Module specifiers are replaced by the given
 * markers, keyed by start offset, or all by one marker for "all".
 */
export function semanticFingerprint(
  parser: API,
  filePath: string,
  content: string,
  moduleReplacements: ReadonlyMap<number, string> | "all",
): string {
  const syntax = withSource(parser, filePath, content, (sourceFile) =>
    syntaxFingerprint(
      sourceFile,
      sourceFile,
      moduleReplacements === "all" ? allModuleSpecifiers(sourceFile) : moduleReplacements,
    ),
  );
  return `${syntax}|comments:${commentFingerprint(content)}`;
}

export interface StaticModuleReference {
  kind: "import" | "export";
  specifier: string;
  specifierStart: number;
  specifierEnd: number;
  rawSpecifier: string;
  line: number;
  sideEffectOnly: boolean;
  structuralKey: string;
}

export function extractStaticModuleReferences(
  parser: API,
  filePath: string,
  content: string,
): StaticModuleReference[] {
  return withSource(parser, filePath, content, (sourceFile) =>
    sourceFile.statements.filter(hasModuleSpecifier).map((statement) => {
      const { moduleSpecifier } = statement;
      const start = moduleSpecifier.getStart(sourceFile);
      return {
        kind: ts.isImportDeclaration(statement) ? "import" : "export",
        specifier: moduleSpecifier.text,
        specifierStart: start,
        specifierEnd: moduleSpecifier.getEnd(),
        rawSpecifier: moduleSpecifier.getText(sourceFile),
        line: sourceFile.getLineAndCharacterOfPosition(start).line + 1,
        sideEffectOnly: ts.isImportDeclaration(statement) && !statement.importClause,
        structuralKey: syntaxFingerprint(
          sourceFile,
          statement,
          new Map([[start, "<specifier>"]]),
        ),
      };
    }),
  );
}

export function findPathSensitiveConstructs(
  parser: API,
  filePath: string,
  content: string,
): string[] {
  const found = new Set<string>();
  const visit = (node: ts.Node): void => {
    if (ts.isIdentifier(node) && (node.text === "__dirname" || node.text === "__filename")) {
      found.add(node.text);
    }
    if (ts.isMetaProperty(node) && node.keywordToken === ts.SyntaxKind.ImportKeyword) {
      found.add("import.meta");
    }
    if (ts.isCallExpression(node)) {
      if (node.expression.kind === ts.SyntaxKind.ImportKeyword) found.add("dynamic import()");
      if (ts.isIdentifier(node.expression) && node.expression.text === "require") {
        found.add("require()");
      }
    }
    node.forEachChild(visit);
  };
  withSource(parser, filePath, content, visit);
  return [...found];
}
