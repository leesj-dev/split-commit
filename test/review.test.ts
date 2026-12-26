import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { after } from "node:test";
import { fileURLToPath } from "node:url";
import { analyzeRepository } from "../src/classifier/classify.js";
import { applySplit } from "../src/planner/applySplit.js";
import { buildSplitPlan } from "../src/planner/buildSplitPlan.js";

const directories: string[] = [];
const cliPath = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../src/cli/index.js",
);

after(() => {
  for (const directory of directories) rmSync(directory, { recursive: true, force: true });
});

function temporaryDirectory(name: string): string {
  const directory = mkdtempSync(path.join(tmpdir(), `split-commit-${name}-`));
  directories.push(directory);
  return directory;
}

function git(root: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd: root, encoding: "utf8" });
}

function write(root: string, filePath: string, content: string | Buffer): void {
  const absolutePath = path.join(root, filePath);
  mkdirSync(path.dirname(absolutePath), { recursive: true });
  writeFileSync(absolutePath, content);
}

function move(root: string, oldPath: string, newPath: string): void {
  mkdirSync(path.dirname(path.join(root, newPath)), { recursive: true });
  renameSync(path.join(root, oldPath), path.join(root, newPath));
}

function repository(files: Record<string, string | Buffer>): string {
  const root = temporaryDirectory("review");
  git(root, "init", "-b", "main");
  git(root, "config", "user.email", "test@example.com");
  git(root, "config", "user.name", "split-commit test");
  write(
    root,
    "tsconfig.json",
    JSON.stringify({
      compilerOptions: { module: "ESNext", moduleResolution: "Bundler", jsx: "preserve" },
      include: ["src"],
    }),
  );
  for (const [filePath, content] of Object.entries(files)) write(root, filePath, content);
  git(root, "add", ".");
  git(root, "commit", "-m", "fixture baseline");
  return root;
}

function ambiguousRepository(): string {
  const root = repository({
    "src/app.ts": 'import { value } from "missing-old";\nexport { value };\n',
  });
  write(root, "src/app.ts", 'import { value } from "missing-new";\nexport { value };\n');
  return root;
}

/** Puts a stand-in for codex or claude on PATH that sends every candidate to `destination`. */
function fakeReviewer(name: "codex" | "claude", destination: string) {
  const directory = temporaryDirectory("bin");
  const argumentsPath = path.join(directory, "arguments.json");
  const executable = path.join(directory, name);
  writeFileSync(
    executable,
    `#!${process.execPath}
const fs = require("node:fs");
const args = process.argv.slice(2);
fs.writeFileSync(${JSON.stringify(argumentsPath)}, JSON.stringify(args));
const input = fs.readFileSync(0, "utf8");
const request = JSON.parse(input.slice(input.indexOf("\\n{") + 1));
const decisions = request.candidates.map(({ classificationId }) => ({
  classificationId, destination: ${JSON.stringify(destination)}, confidence: "high", reason: "fixture",
}));
const output = args.indexOf("--output-last-message");
if (output >= 0) fs.writeFileSync(args[output + 1], JSON.stringify({ decisions }));
else process.stdout.write(JSON.stringify({ structured_output: { decisions } }));
`,
  );
  chmodSync(executable, 0o755);
  return {
    environment: { ...process.env, PATH: `${directory}${path.delimiter}${process.env.PATH}` },
    readArguments: () => JSON.parse(readFileSync(argumentsPath, "utf8")) as string[],
  };
}

for (const name of ["codex", "claude"] as const) {
  test(`${name} review keeps its session and its decision selects the commit`, () => {
    for (const destination of ["A", "B"]) {
      const root = ambiguousRepository();
      const reviewer = fakeReviewer(name, destination);
      const output = execFileSync(
        process.execPath,
        [cliPath, "split", "--dry-run", "--json", "--review", name, "--cwd", root],
        { encoding: "utf8", env: reviewer.environment },
      );
      const { patches } = JSON.parse(output) as {
        patches: Record<"a" | "b", { files: number }>;
      };
      assert.equal(patches.a.files, destination === "A" ? 1 : 0);
      assert.equal(patches.b.files, destination === "B" ? 1 : 0);

      const args = reviewer.readArguments();
      assert.ok(!args.includes("--ephemeral"));
      assert.ok(!args.includes("--no-session-persistence"));
    }
  });
}

test("an invalid reviewer decision stops the split", () => {
  const root = ambiguousRepository();
  const reviewer = fakeReviewer("codex", "C");
  const result = spawnSync(
    process.execPath,
    [cliPath, "apply", "--review", "codex", "--cwd", root],
    { encoding: "utf8", env: reviewer.environment },
  );
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /destination must be A or B/);
  assert.equal(git(root, "rev-list", "--count", "HEAD").trim(), "1");
});

for (const { name, extension, before, after: changed } of [
  {
    name: "JSX text",
    extension: "tsx",
    before: "export const View = () => <p>old text</p>;\n",
    after: "export const View = () => <p>new text</p>;\n",
  },
  {
    name: "template string",
    extension: "ts",
    before: "export const label = (n: number) => `old ${n}`;\n",
    after: "export const label = (n: number) => `new ${n}`;\n",
  },
  {
    name: "trailing JSDoc",
    extension: "ts",
    before: "export const value = 1;\n/** old */\n",
    after: "export const value = 1;\n/** new */\n",
  },
]) {
  test(`a moved file with a changed ${name} is not mechanical`, () => {
    const root = repository({ [`src/old.${extension}`]: before });
    move(root, `src/old.${extension}`, `src/new.${extension}`);
    write(root, `src/new.${extension}`, changed);
    const report = analyzeRepository(root);
    assert.equal(report.mechanical.length, 0);
    assert.ok(report.behavioral.length >= 1);
  });
}

test("a file mode change next to an import update stays out of commit B", { skip: process.platform === "win32" }, () => {
  const root = repository({
    "src/lib/value.ts": "export const value = 1;\n",
    "src/app.ts": 'import { value } from "./lib/value";\nexport { value };\n',
  });
  move(root, "src/lib/value.ts", "src/state/value.ts");
  write(root, "src/app.ts", 'import { value } from "./state/value";\nexport { value };\n');
  chmodSync(path.join(root, "src/app.ts"), 0o755);
  applySplit(buildSplitPlan(root));
  assert.match(git(root, "ls-tree", "HEAD~1", "src/app.ts"), /^100755/);
  assert.match(git(root, "show", "HEAD~1:src/app.ts"), /lib\/value/);
  assert.match(git(root, "show", "HEAD:src/app.ts"), /state\/value/);
});

test("applying a split keeps the bytes of a source file that is not UTF-8", () => {
  const source = (specifier: string, value: number) =>
    Buffer.concat([
      Buffer.from(`import { value } from "${specifier}";\n// `),
      Buffer.from([0xb0, 0xa1, 0xff]),
      Buffer.from(`\nexport const result = value + ${value};\n`),
    ]);
  const root = repository({
    "src/lib/value.ts": "export const value = 1;\n",
    "src/app.ts": source("./lib/value", 1),
  });
  move(root, "src/lib/value.ts", "src/state/value.ts");
  write(root, "src/app.ts", source("./state/value", 2));
  applySplit(buildSplitPlan(root));
  const committed = (revision: string) =>
    execFileSync("git", ["show", `${revision}:src/app.ts`], { cwd: root, encoding: "buffer" });
  assert.deepEqual(committed("HEAD~1"), source("./lib/value", 2));
  assert.deepEqual(committed("HEAD"), source("./state/value", 2));
  assert.equal(git(root, "status", "--porcelain"), "");
});
