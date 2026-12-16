#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const file = process.argv[2] || path.join(repo, "src/claude_mcp_plugin/code.js");
const rel = path.relative(repo, file);

try {
  execFileSync(process.execPath, ["--check", file], { stdio: "pipe" });
} catch (err) {
  process.stderr.write(String(err.stderr || err.message));
  process.exit(1);
}

const source = ts.createSourceFile(file, fs.readFileSync(file, "utf8"), ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
const problems = [];
const report = (node, what) => {
  const { line, character } = source.getLineAndCharacterOfPosition(node.getStart(source));
  problems.push(`${rel}:${line + 1}:${character + 1} ${what}`);
};

const visit = (node) => {
  if (node.questionDotToken) report(node, "optional chaining (?.)");
  if (ts.isBinaryExpression(node)) {
    const op = node.operatorToken.kind;
    if (op === ts.SyntaxKind.QuestionQuestionToken) report(node, "nullish coalescing (??)");
    if (op === ts.SyntaxKind.QuestionQuestionEqualsToken) report(node, "nullish assignment (??=)");
  }
  ts.forEachChild(node, visit);
};
visit(source);

if (problems.length) {
  console.error("The Figma plugin sandbox does not support these (see AGENTS.md, Conventions):");
  for (const p of problems) console.error(`  ${p}`);
  process.exit(1);
}
console.log(`${rel}: syntax ok, no ?. / ?? / ??=`);
