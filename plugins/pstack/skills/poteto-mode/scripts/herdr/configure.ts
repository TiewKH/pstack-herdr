#!/usr/bin/env bun

import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { ensureDependenciesInstalled, loadCommander } from "../bootstrap.ts";
import {
  buildRoutes,
  expandHome,
  loadRoutes,
  parseSetupInput,
  renderRoutesYaml,
  writeRoutesAtomic,
} from "./config.ts";

interface Options {
  input: string;
  output: string;
  dryRun: boolean;
  check: boolean;
}

async function main(): Promise<void> {
  ensureDependenciesInstalled();
  const { Command } = await loadCommander();
  const program = new Command("configure-herdr")
    .description("Deterministically write pstack Herdr routes from JSON input")
    .requiredOption("--input <path>", "JSON setup input")
    .option(
      "--output <path>",
      "routes output path",
      "~/.config/pstack-herdr/routes.yaml"
    )
    .option("--dry-run", "print canonical YAML without writing", false)
    .option(
      "--check",
      "validate input and existing output without writing",
      false
    );

  program.parse(process.argv);
  const options = program.opts<Options>();
  const input = parseSetupInput(readFileSync(resolve(options.input), "utf8"));
  const outputPath = expandHome(options.output);
  const existing = existsSync(outputPath) ? loadRoutes(options.output) : {};
  const next = buildRoutes(existing, input);

  if (options.dryRun) {
    process.stdout.write(renderRoutesYaml(next));
    return;
  }

  if (options.check) {
    const yaml = renderRoutesYaml(next);
    const current = existsSync(outputPath)
      ? readFileSync(outputPath, "utf8")
      : "";
    if (current !== yaml) {
      throw new Error("routes file does not match the requested setup input");
    }
    process.stdout.write("routes are valid and current\n");
    return;
  }

  const result = writeRoutesAtomic(options.output, next);
  process.stdout.write(
    `${result.changed ? "updated" : "unchanged"} ${result.path}\n`
  );
}

if (import.meta.main) {
  main().catch((error) => {
    process.stderr.write(
      `${error instanceof Error ? error.message : String(error)}\n`
    );
    process.exit(1);
  });
}
