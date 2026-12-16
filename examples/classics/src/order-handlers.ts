import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { AgentPort, BoundNet, ShellRunner } from "@petrus/drivers";
import { bindLoweredNet, createDefaultDriverRegistry } from "@petrus/drivers";
import type { LoweredNet } from "@petrus/net-text";
import { readNet } from "@petrus/net-text";
import type { Clock } from "@petrus/runtime";

/** Absolute path to the classical declarative handler net validated in Passo 0. */
export const orderHandlersNetPath: string = join(import.meta.dirname, "..", "nets", "order-handlers.pnet");

/** Absolute path to the companion scenario play for `nets/order-handlers.pnet`. */
export const orderHandlersPlayPath: string = join(import.meta.dirname, "..", "nets", "order-handlers.play");

/** Parses and lowers `nets/order-handlers.pnet` into its base net, closed analysis net, and handler specs. */
export function loadOrderHandlersNet(): LoweredNet {
	const source = readFileSync(orderHandlersNetPath, "utf8");
	const read = readNet(source);
	if (!read.ok) {
		throw new Error(read.error.map((diagnostic) => diagnostic.message).join("; "));
	}
	return read.value;
}

/** Injected seams and timing parameters for binding `nets/order-handlers.pnet` to `@petrus/drivers`. */
export type OrderHandlersEnv = {
	readonly clock: Clock;
	readonly agentPort: AgentPort;
	readonly shellRunner: ShellRunner;
	readonly coolDownMs: number;
	readonly namespace?: string;
	readonly humanTimeoutMs?: number;
};

/**
 * Binds all four declarative handler transitions of `nets/order-handlers.pnet` (`triage`, `human_review`,
 * `cool_down`, `ship`) to the built-in Pi Durable drivers (`agent`, `human`, `delay`, `shell`).
 */
export function bindOrderHandlers(lowered: LoweredNet, env: OrderHandlersEnv): BoundNet {
	const humanConfig = {
		prompt: "Approve escalated order {{o.id}} (amount {{o.amount}})?",
		options: [
			{ variant: "approve", label: "Approve" },
			{ variant: "reject", label: "Reject" },
		],
		...(env.humanTimeoutMs !== undefined ? { timeoutMs: env.humanTimeoutMs, timeoutVariant: "reject" } : {}),
	};

	return bindLoweredNet(
		lowered,
		{
			triage: {
				driver: "agent",
				config: {
					prompt: "Triage order {{o.id}} (amount {{o.amount}})",
					profile: "order-triage",
					timeoutVariant: "escalate",
				},
			},
			human_review: {
				driver: "human",
				config: humanConfig,
			},
			cool_down: {
				driver: "delay",
				config: {
					delayMs: env.coolDownMs,
					variant: "elapsed",
				},
			},
			ship: {
				driver: "shell",
				config: {
					command: "ship-order",
					args: ["--id", "{{o.id}}", "--amount", "{{o.amount}}"],
					okVariant: "ok",
					failVariant: "fail",
					timeoutVariant: "fail",
				},
			},
		},
		createDefaultDriverRegistry(),
		{
			clock: env.clock,
			agentPort: env.agentPort,
			shellRunner: env.shellRunner,
			...(env.namespace !== undefined ? { namespace: env.namespace } : {}),
		},
	);
}
