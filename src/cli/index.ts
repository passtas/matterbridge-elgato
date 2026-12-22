#!/usr/bin/env node

import { defaultDeps, runCli } from "./run.ts";

const code = await runCli(process.argv.slice(2), defaultDeps());
process.exitCode = code;
