#!/usr/bin/env node
import {
  resolve,
  dirname,
  relative,
  join,
  basename,
  isAbsolute,
} from "node:path";
import { existsSync, mkdirSync } from "node:fs";
import { readFile, writeFile, rename, unlink } from "node:fs/promises";
import {
  parseConfig,
  normalizeEntryNames,
  backfillCodes,
  collectEntries,
  renderTs,
  renderGo,
  renderRust,
  hasMarker,
  markerFor,
  langFromPath,
  PROJECT_URL,
  REGENERATE_COMMAND,
  type Lang,
  type Config,
  type Output,
} from "./lib.ts";

const CONFIG_FILENAME = "errkit.json";
const MAX_WALK_DEPTH = 40;

const SCHEMA_URL = "https://unpkg.com/errkit@latest/schema.json";

const STARTER = `{
  "$schema": "${SCHEMA_URL}",
  "outputs": [],
  "common": {},
  "scopes": {}
}
`;

function fail(message: string): never {
  process.stderr.write(`Error: ${message}\n`);
  process.exit(1);
}

function formatPath(path: string): string {
  const rel = relative(process.cwd(), path);
  if (rel === "") return `./${basename(path)}`;
  if (rel.startsWith("..")) return path;
  return `./${rel}`;
}

async function findConfig(startDir: string): Promise<string | null> {
  let dir = resolve(startDir);
  for (let i = 0; i < MAX_WALK_DEPTH; i++) {
    const candidate = join(dir, CONFIG_FILENAME);
    if (existsSync(candidate)) return candidate;
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return null;
}

async function writeFileAtomic(path: string, content: string): Promise<void> {
  const tmp = `${path}.${process.pid}.${Date.now()}.tmp`;
  try {
    await writeFile(tmp, content);
    await rename(tmp, path);
  } catch (err) {
    try {
      await unlink(tmp);
    } catch {}
    throw err;
  }
}

const USAGE = `Usage:
  errkit init              Create errkit.json in the current directory
  errkit generate          Read errkit.json, backfill codes, write output files
                           (aliases: gen, g)
  errkit --help            Show this help

Workflow: edit errkit.json (never the generated files), then run
\`${REGENERATE_COMMAND}\`.
Docs: ${PROJECT_URL}
`;

function usage(): never {
  process.stderr.write(USAGE);
  process.exit(1);
}

async function cmdInit(): Promise<void> {
  const target = resolve(process.cwd(), CONFIG_FILENAME);
  if (existsSync(target)) {
    fail(`${formatPath(target)} already exists`);
  }
  try {
    await writeFileAtomic(target, STARTER);
  } catch {
    fail(`Failed to write ${formatPath(target)}`);
  }
  process.stdout.write(`Created ${formatPath(target)}\n`);
  process.stdout.write(
    `Next: edit it, then run \`${REGENERATE_COMMAND}\`.\n`,
  );
}

function goPackageName(output: Output): string {
  if (output.package) return output.package;
  const parent = basename(dirname(output.path));
  if (/^[a-z_][a-z0-9_]*$/.test(parent)) return parent;
  return "errs";
}

async function writeOutput(
  configDir: string,
  output: Output,
  config: Config,
): Promise<{ status: "written" | "unchanged"; lang: Lang; absPath: string }> {
  const lang = langFromPath(output.path);
  const { entries, warnings } = collectEntries(config, output);
  for (const w of warnings) {
    process.stderr.write(`warning: ${w}\n`);
  }
  const absPath = resolve(configDir, output.path);
  const sourcePath = relative(
    dirname(absPath),
    join(configDir, CONFIG_FILENAME),
  ).replace(/\\/g, "/");
  const source = isAbsolute(sourcePath)
    ? CONFIG_FILENAME
    : sourcePath.startsWith(".")
      ? sourcePath
      : `./${sourcePath}`;

  const rendered = renderOutput(lang, entries, output, source);

  if (existsSync(absPath)) {
    const existing = await readFile(absPath, "utf8");
    if (existing === rendered) return { status: "unchanged", lang, absPath };
    if (!hasMarker(existing, markerFor(lang))) {
      fail(
        `Refusing to overwrite ${formatPath(absPath)} — file exists and is not managed by errkit`,
      );
    }
  } else {
    mkdirSync(dirname(absPath), { recursive: true });
  }

  try {
    await writeFileAtomic(absPath, rendered);
  } catch {
    fail(`Failed to write ${formatPath(absPath)}`);
  }
  return { status: "written", lang, absPath };
}

function renderOutput(
  lang: Lang,
  entries: ReturnType<typeof collectEntries>["entries"],
  output: Output,
  source: string,
): string {
  if (lang === "ts") return renderTs(entries, { source });
  if (lang === "go") return renderGo(entries, goPackageName(output), { source });
  return renderRust(entries, { source });
}

async function cmdGenerate(): Promise<void> {
  const configPath = await findConfig(process.cwd());
  if (!configPath) {
    fail(`${CONFIG_FILENAME} not found. Run \`bunx errkit init\` first.`);
  }

  let raw = await readFile(configPath, "utf8");
  let normalized = 0;
  let config: Config;
  try {
    const result = normalizeEntryNames(raw);
    raw = result.content;
    normalized = result.changed;
    config = parseConfig(raw);
  } catch (err) {
    fail(`${formatPath(configPath)}: ${(err as Error).message}`);
  }

  const { content: updated, added } = backfillCodes(raw, config);
  if (normalized > 0 || added > 0) {
    try {
      await writeFileAtomic(configPath, updated);
    } catch {
      fail(`Failed to update ${formatPath(configPath)}`);
    }
    config = parseConfig(updated);
    if (normalized > 0) {
      process.stdout.write(
        `Normalized ${normalized} error name${normalized === 1 ? "" : "s"} in ${formatPath(configPath)}\n`,
      );
    }
    if (added > 0) {
      process.stdout.write(
        `Assigned ${added} code${added === 1 ? "" : "s"} in ${formatPath(configPath)}\n`,
      );
    }
  }

  const outputs = config.outputs ?? [];
  if (outputs.length === 0) {
    process.stdout.write(
      `No outputs configured. Add entries to \`outputs\` in ${formatPath(configPath)}.\n`,
    );
    return;
  }

  const configDir = dirname(configPath);
  for (const output of outputs) {
    let result: Awaited<ReturnType<typeof writeOutput>>;
    try {
      result = await writeOutput(configDir, output, config);
    } catch (err) {
      fail(`${output.path}: ${(err as Error).message}`);
    }
    const { status, lang, absPath } = result;
    if (status === "written") {
      process.stdout.write(`Wrote ${formatPath(absPath)} (${lang})\n`);
    } else {
      process.stdout.write(`Unchanged ${formatPath(absPath)} (${lang})\n`);
    }
  }
}

async function main(): Promise<void> {
  const [cmd, ...rest] = process.argv.slice(2);
  if (cmd === "--help" || cmd === "-h" || cmd === "help") {
    if (rest.length > 0) fail(`unexpected argument: ${rest[0]}`);
    process.stdout.write(USAGE);
    return;
  }
  if (
    (cmd === "init" ||
      cmd === "generate" ||
      cmd === "gen" ||
      cmd === "g") &&
    rest.length === 1 &&
    (rest[0] === "--help" || rest[0] === "-h")
  ) {
    process.stdout.write(USAGE);
    return;
  }
  if (cmd === "init") {
    if (rest.length > 0) fail(`unexpected argument: ${rest[0]}`);
    await cmdInit();
    return;
  }
  if (cmd === "generate" || cmd === "gen" || cmd === "g") {
    if (rest.length > 0) fail(`unexpected argument: ${rest[0]}`);
    await cmdGenerate();
    return;
  }
  usage();
}

await main();
