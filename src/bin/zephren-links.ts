#!/usr/bin/env bun
import { runZephrenLinks } from "../links";

// Dedicated CLI entrypoint for package.json bin
runZephrenLinks(process.argv.slice(2));
