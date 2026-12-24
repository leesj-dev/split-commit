#!/usr/bin/env node
import { analyzeRepository } from "../classifier/classify.js";
import { buildSplitPlan } from "../planner/buildSplitPlan.js";
import { applySplit, resolveCommitMessages } from "../planner/applySplit.js";
import { stageSplitPart } from "../planner/stageSplitPart.js";
import { writeSplitArtifacts } from "../planner/writeSplitArtifacts.js";
import type {
  AmbiguousReviewerOptions,
  AmbiguousReviewerProvider,
} from "../reviewer/aiReviewer.js";
import { ambiguousClassificationId } from "../reviewer/aiReviewer.js";
import type { AnalysisReport } from "../types.js";
import {
  formatApplyDryRun,
  formatApplyResult,
  formatDryRun,
  formatReport,
  formatWrittenPlan,
} from "./report.js";

interface ParsedArguments {
  command: "report" | "split" | "stage-a" | "stage-b" | "apply" | "help";
  cwd: string;
  verbose: boolean;
  json: boolean;
  dryRun: boolean;
  outputDirectory?: string;
  review?: AmbiguousReviewerProvider;
  model?: string;
  effort?: string;
  adapter?: string;
  file?: string;
  commitMessages: string[];
}

function usage(): string {
  return `split-commit — conservative semantic Git change classifier

Usage:
  split-commit report [--verbose] [--json] [--review <provider>] [--cwd <path>]
  split-commit split [--dry-run] [--output-dir <path>] [--review <provider>] [--cwd <path>]
  split-commit stage-a [--dry-run] [--review <provider>] [--cwd <path>]
  split-commit stage-b [--dry-run] [--review <provider>] [--cwd <path>]
  split-commit apply ["message A"] ["message B"] [--dry-run] [--review <provider>] [--cwd <path>]

AI review:
  --review codex|claude|command|file
  --model <model>       Model override for Codex or Claude Code
  --effort <level>      Reasoning effort override for Codex or Claude Code
  --command <path>      Executable JSON adapter used with --review command
  --file <path>         Structured decisions produced by the Desktop skill

Policy:
  B  deterministic mechanical changes plus AI-reviewed ambiguous changes assigned to B
  A  behavioral changes plus ambiguous changes assigned to A
  AI-reviewed ambiguous changes follow the reviewer's A/B decision

Safety:
  split writes patch artifacts but never modifies the index
  stage-a/stage-b require an index that is clean relative to HEAD
  apply commits A first, reanalyzes, then commits B
  without --review, ambiguous changes are included in A`;
}

const COMMANDS = ["report", "split", "stage-a", "stage-b", "apply"] as const;
const REVIEW_PROVIDERS = ["codex", "claude", "command", "file"] as const;

type ValueOption =
  | "outputDirectory"
  | "model"
  | "effort"
  | "adapter"
  | "file"
  | "cwd";

const VALUE_OPTIONS = new Map<string, { key: ValueOption; requirement: string }>([
  ["--model", { key: "model", requirement: "a model name" }],
  ["--effort", { key: "effort", requirement: "a level" }],
  ["--command", { key: "adapter", requirement: "an executable path" }],
  ["--file", { key: "file", requirement: "a path" }],
  ["--output-dir", { key: "outputDirectory", requirement: "a path" }],
  ["--cwd", { key: "cwd", requirement: "a path" }],
]);

function parseArguments(argv: string[]): ParsedArguments {
  const args: ParsedArguments = {
    command: COMMANDS.find((command) => command === argv[0]) ?? "help",
    cwd: process.cwd(),
    verbose: false,
    json: false,
    dryRun: false,
    commitMessages: [],
  };
  for (let index = 1; index < argv.length; index += 1) {
    const argument = argv[index]!;
    const valueOption = VALUE_OPTIONS.get(argument);
    if (argument === "--" && args.command === "apply") {
      args.commitMessages.push(...argv.slice(index + 1));
      break;
    } else if (argument === "--verbose" || argument === "-v") args.verbose = true;
    else if (argument === "--json") args.json = true;
    else if (argument === "--dry-run") args.dryRun = true;
    else if (argument === "--review") {
      index += 1;
      const provider = REVIEW_PROVIDERS.find((value) => value === argv[index]);
      if (!provider) {
        throw new Error("--review requires codex, claude, command, or file");
      }
      args.review = provider;
    } else if (valueOption) {
      index += 1;
      const value = argv[index];
      if (!value) throw new Error(`${argument} requires ${valueOption.requirement}`);
      args[valueOption.key] = value;
    } else if (argument === "--help" || argument === "-h") {
      return { ...args, command: "help" };
    } else if (args.command === "apply") {
      args.commitMessages.push(argument);
    } else {
      throw new Error(`Unknown argument: ${argument}`);
    }
  }
  validateReviewArguments(args);
  return args;
}

function validateReviewArguments({
  review,
  model,
  effort,
  adapter,
  file,
}: ParsedArguments): void {
  if ((model || effort) && !review) {
    throw new Error("--model and --effort require --review");
  }
  if ((model || effort) && review !== "codex" && review !== "claude") {
    throw new Error(
      "--model and --effort are only valid with --review codex or claude",
    );
  }
  if (adapter && review !== "command") {
    throw new Error("--command is only valid with --review command");
  }
  if (review === "command" && !adapter) {
    throw new Error("--command is required with --review command");
  }
  if (file && review !== "file") {
    throw new Error("--file is only valid with --review file");
  }
  if (review === "file" && !file) {
    throw new Error("--file is required with --review file");
  }
}

function reviewOptions(args: ParsedArguments): AmbiguousReviewerOptions | undefined {
  if (!args.review) return undefined;
  return {
    provider: args.review,
    ...(args.model ? { model: args.model } : {}),
    ...(args.effort ? { effort: args.effort } : {}),
    ...(args.adapter ? { command: args.adapter } : {}),
    ...(args.file ? { file: args.file } : {}),
  };
}

function serializableReport(report: AnalysisReport): object {
  return {
    ...report,
    ambiguous: report.ambiguous.map((item) => ({
      ...item,
      classificationId: ambiguousClassificationId(item),
    })),
  };
}

function serializablePlan(plan: ReturnType<typeof buildSplitPlan>): object {
  return {
    root: plan.root,
    baseCommit: plan.baseCommit,
    report: serializableReport(plan.report),
    patches: { a: plan.a.metadata, b: plan.b.metadata },
  };
}

/** Prints the JSON form with --json, the text form otherwise. */
function print(json: boolean, value: () => object, text: () => string): void {
  process.stdout.write(`${json ? JSON.stringify(value(), null, 2) : text()}\n`);
}

function progress(message: string): void {
  if (process.stderr.isTTY) process.stderr.write(`split-commit: ${message}\n`);
}

function main(): void {
  const args = parseArguments(process.argv.slice(2));
  const { command, json, verbose } = args;
  if (command === "help") {
    process.stdout.write(`${usage()}\n`);
    return;
  }
  if (args.outputDirectory && command !== "split") {
    throw new Error("--output-dir is only valid with the split command");
  }
  const reviewer = reviewOptions(args);
  if (command === "report") {
    const report = reviewer
      ? buildSplitPlan(args.cwd, { reviewer }).report
      : analyzeRepository(args.cwd);
    print(json, () => serializableReport(report), () => formatReport(report, verbose));
    return;
  }

  progress("building split plan...");
  const plan = buildSplitPlan(args.cwd, reviewer ? { reviewer } : {});
  progress("split plan ready.");

  if (command === "apply") {
    if (args.dryRun) {
      const messages = resolveCommitMessages(args.commitMessages);
      print(
        json,
        () => ({ ...serializablePlan(plan), commitMessages: messages }),
        () => formatApplyDryRun(plan, messages, verbose),
      );
      return;
    }
    const result = applySplit(plan, args.commitMessages);
    print(json, () => result, () => formatApplyResult(result));
    return;
  }

  if (args.dryRun) {
    print(json, () => serializablePlan(plan), () => formatDryRun(plan, verbose));
    return;
  }

  if (command === "split") {
    const written = writeSplitArtifacts(plan, args.outputDirectory);
    print(
      json,
      () => ({ ...serializablePlan(plan), artifacts: written }),
      () => formatWrittenPlan(plan, written.outputDirectory, verbose),
    );
    return;
  }

  const part = command === "stage-a" ? "a" : "b";
  stageSplitPart(plan, part);
  const { metadata } = plan[part];
  print(
    json,
    () => ({ staged: part.toUpperCase(), patch: metadata }),
    () =>
      `${formatReport(plan.report, verbose)}\n\nStaged commit ${part.toUpperCase()}: ${metadata.files} files. Working tree was preserved.`,
  );
}

try {
  main();
} catch (error) {
  process.stderr.write(`split-commit: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
}
