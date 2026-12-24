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
  // The compiler drops a leading BOM, which would shift every reported offset,
  // and rejects the lone surrogates that stand for non-UTF-8 bytes.
  const text = content.replace(/^\uFEFF/, " ").replace(/\p{Surrogate}/gu, "\uFFFD");
  const lease = parser.createSourceFile(filePath, text, {
    scriptKind: scriptKindFor(filePath),
  });
  try {
    return use(lease.sourceFile);
  } finally {
    lease.dispose();
  }
}

/** Lists the comments in text that holds no tokens. */
function commentsIn(trivia: string): string[] {
  const comments: string[] = [];
  if (!trivia.trim()) return comments;
  const scanner = ts.createScanner(false, ts.LanguageVariant.Standard, trivia);
  for (let token = scanner.scan(); token !== ts.SyntaxKind.EndOfFile; token = scanner.scan()) {
    if (
      token === ts.SyntaxKind.SingleLineCommentTrivia ||
      token === ts.SyntaxKind.MultiLineCommentTrivia ||
      token === ts.SyntaxKind.ConflictMarkerTrivia
    ) {
      comments.push(scanner.getTokenText().replace(/\r\n/g, "\n"));
    }
  }
  return comments;
}

/** Collapses JSX text the way the compiler does, so indentation is not content. */
function jsxTextContent(text: string): string {
  const lines = text.split(/\r?\n/);
  return lines
    .map((line, index) => {
      const start = index === 0 ? line : line.replace(/^[ \t]+/, "");
      return index === lines.length - 1 ? start : start.replace(/[ \t]+$/, "");
    })
    .filter(Boolean)
    .join(" ");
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

/**
 * Serializes a subtree with the text of every token, substituting the module
 * specifiers that start at the given offsets. Text comes from `content` because
 * the parser's copy has non-UTF-8 bytes replaced.
 */
function syntaxFingerprint(
  sourceFile: ts.SourceFile,
  content: string,
  root: ts.Node,
  moduleReplacements: ReadonlyMap<number, string>,
  includeComments: boolean,
): string {
  const tokens: string[] = [];
  let previousEnd = root.pos;
  const push = (label: string | number, start: number, end: number, text: string): void => {
    if (includeComments) {
      for (const comment of commentsIn(content.slice(previousEnd, start))) {
        tokens.push(`comment:${JSON.stringify(comment)}`);
      }
    }
    previousEnd = Math.max(previousEnd, end);
    tokens.push(`${label}:${JSON.stringify(text)}`);
  };
  const visit = (node: ts.Node): void => {
    const start = node.getStart(sourceFile);
    const replacement = moduleReplacements.get(start);
    if (replacement !== undefined && ts.isStringLiteral(node)) {
      push("module", start, node.end, replacement);
      return;
    }
    if (ts.isJsxText(node)) {
      // Leading whitespace and comment-like text are content here, not trivia.
      push(node.kind, node.pos, node.end, jsxTextContent(content.slice(node.pos, node.end)));
      return;
    }

    // JSDoc is a comment, so the gap before the next token covers it. It can hang
    // off any node, even the end of the file.
    const children = node
      .getChildren(sourceFile)
      .filter((child) => child.kind !== ts.SyntaxKind.JSDoc);
    if (children.length === 0) {
      // A CRLF inside a template literal means LF.
      const text = content.slice(start, node.end).replace(/\r\n/g, "\n");
      push(node.kind, start, node.end, text);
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
      content,
      sourceFile,
      moduleReplacements === "all" ? allModuleSpecifiers(sourceFile) : moduleReplacements,
      true,
    ),
  );
  return `${ts.getShebang(content) ?? ""}|${syntax}`;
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
        rawSpecifier: content.slice(start, moduleSpecifier.getEnd()),
        line: sourceFile.getLineAndCharacterOfPosition(start).line + 1,
        sideEffectOnly: ts.isImportDeclaration(statement) && !statement.importClause,
        structuralKey: syntaxFingerprint(
          sourceFile,
          content,
          statement,
          new Map([[start, "<specifier>"]]),
          false,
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
