/**
 * `pnpm net-check [--json] [--max-states N] FILE...` checks net files: it reads each one, builds its net, and proves
 * the facts of packages/net-check/README.md. The exit code is 0 when every file passed.
 */
import { netCheckCommand } from "../packages/net-check/src/index.ts";
import { readText } from "./read-text.ts";

const { stdout, stderr, exitCode } = netCheckCommand(process.argv.slice(2), readText);
process.stdout.write(stdout);
process.stderr.write(stderr);
process.exitCode = exitCode;
