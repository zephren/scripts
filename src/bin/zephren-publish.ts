#!/usr/bin/env bun
import { runZephrenPublish } from "../publish";

// Dedicated CLI entrypoint for package.json bin
await runZephrenPublish(process.argv.slice(2));
