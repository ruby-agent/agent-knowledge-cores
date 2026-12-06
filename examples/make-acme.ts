#!/usr/bin/env bun
// Write the synthetic "Acme widgets" history (~200 messages, made-up project,
// a few planted FAKE secrets for kc scrub to find) to stdout as messages.jsonl.
//   bun examples/make-acme.ts > raw.jsonl
// The data is generated, not stored, so the repository holds no history.
import { acmeMessages } from '../tests/fixtures/acme.ts';

for (const m of acmeMessages()) process.stdout.write(JSON.stringify(m) + '\n');
