/**
 * `pnpm net-play [--json] FILE...` plays scenario files: each one names a net file, relative to the play, and steps
 * that fire transitions, add tokens and expect markings (packages/net-play/README.md). The exit code is 0 when every
 * play passed.
 */
import { netPlayCommand } from "../packages/net-play/src/index.ts";
import { readText } from "./read-text.ts";

const { stdout, stderr, exitCode } = netPlayCommand(process.argv.slice(2), readText);
process.stdout.write(stdout);
process.stderr.write(stderr);
process.exitCode = exitCode;
