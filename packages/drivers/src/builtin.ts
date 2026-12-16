import { agentDriver } from "./agent-driver.ts";
import type { DriverExtension, DriverRegistry } from "./contract.ts";
import { createDriverRegistry } from "./contract.ts";
import { delayDriver } from "./delay-driver.ts";
import { humanDriver } from "./human-driver.ts";
import { shellDriver } from "./shell-driver.ts";

/** The four built-in Pi Durable drivers: `agent`, `human`, `shell`, and `delay`. */
export const builtinDrivers: readonly DriverExtension[] = [agentDriver, humanDriver, shellDriver, delayDriver];

/** Creates a `DriverRegistry` pre-populated with the four built-in drivers (`agent`, `human`, `shell`, `delay`). */
export function createDefaultDriverRegistry(): DriverRegistry {
	return createDriverRegistry(builtinDrivers);
}
