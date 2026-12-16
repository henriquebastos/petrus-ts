import type { Context } from "@earendil-works/chord/context";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Storage } from "@earendil-works/pi-durable";
import type { AgentPort, ShellRunner } from "@petrus/drivers";
import type {
	CommandRunner,
	DeployWorkflowResult,
	OpenPetrusHostOptions,
	PetrusHost,
	SetTimer,
	SettleInput,
	StartInstanceResult,
} from "@petrus/host";
import { openPetrusHost } from "@petrus/host";
import { definitionOrder } from "@petrus/petri-net";
import type { Clock } from "@petrus/runtime";
import { createReadinessIngressRegistry, readCommitMetadata } from "./ingress.ts";
import type { ReadinessManifestOptions } from "./manifest.ts";
import { loadReadinessManifest } from "./manifest.ts";
import { createReviewMemoryAgentPort, parseReviewWorkBinding, saveReviewFindings } from "./review-memory.ts";
import type { BeforePublishCommitHook, BeforePublishWriteHook, LocalCiEvaluator } from "./shell.ts";
import { createReadinessShellRunner } from "./shell.ts";

/** Options for opening an offline `@petrus/host` configured for `pr-readiness`. */
export type OpenReadinessHostOptions = {
	readonly sqlitePath?: string;
	readonly storage?: Storage;
	readonly reportPath: string;
	readonly repoPath?: string;
	readonly clock: Clock;
	readonly setTimer: SetTimer;
	readonly nonce: OpenPetrusHostOptions["nonce"];
	readonly agentPort: AgentPort;
	readonly ciCommand?: readonly [string, ...string[]];
	readonly evaluateCi?: LocalCiEvaluator;
	readonly runCommand?: CommandRunner;
	readonly shellRunner?: ShellRunner;
	readonly onBeforePublishWrite?: BeforePublishWriteHook;
	readonly onBeforePublishCommit?: BeforePublishCommitHook;
	readonly onIngressError?: (error: unknown) => void;
	readonly autoResume?: boolean;
};

type HostHolder = { host: PetrusHost | undefined };

function buildShellRunner(options: OpenReadinessHostOptions, holder: HostHolder): ShellRunner {
	if (options.shellRunner !== undefined) {
		return options.shellRunner;
	}
	return createReadinessShellRunner({
		reportPath: options.reportPath,
		now: options.clock.now,
		...optionalShellSettings(options),
		...optionalPublishHooks(options),
		resolveCommit: (instanceId, seq) =>
			holder.host === undefined
				? Promise.resolve(undefined)
				: readCommitMetadata(holder.host.harness, instanceId, seq, BACKGROUND_CONTEXT),
	});
}

function optionalShellSettings(
	options: OpenReadinessHostOptions,
): Pick<OpenReadinessHostOptions, "repoPath" | "ciCommand" | "evaluateCi"> {
	return {
		...(options.repoPath !== undefined ? { repoPath: options.repoPath } : {}),
		...(options.ciCommand !== undefined ? { ciCommand: options.ciCommand } : {}),
		...(options.evaluateCi !== undefined ? { evaluateCi: options.evaluateCi } : {}),
	};
}

function optionalPublishHooks(
	options: OpenReadinessHostOptions,
): Pick<OpenReadinessHostOptions, "onBeforePublishWrite" | "onBeforePublishCommit"> {
	return {
		...(options.onBeforePublishWrite !== undefined ? { onBeforePublishWrite: options.onBeforePublishWrite } : {}),
		...(options.onBeforePublishCommit !== undefined ? { onBeforePublishCommit: options.onBeforePublishCommit } : {}),
	};
}

function optionalStorageOptions(
	options: OpenReadinessHostOptions,
): Pick<OpenPetrusHostOptions, "sqlitePath" | "storage"> {
	return {
		...(options.sqlitePath !== undefined ? { sqlitePath: options.sqlitePath } : {}),
		...(options.storage !== undefined ? { storage: options.storage } : {}),
	};
}

function optionalHostCallbacks(
	options: OpenReadinessHostOptions,
): Pick<OpenPetrusHostOptions, "runCommand" | "onIngressError" | "autoResume"> {
	return {
		...(options.runCommand !== undefined ? { runCommand: options.runCommand } : {}),
		...(options.onIngressError !== undefined ? { onIngressError: options.onIngressError } : {}),
		...(options.autoResume !== undefined ? { autoResume: options.autoResume } : {}),
	};
}

async function persistReviewSummaryIfPresent(
	host: PetrusHost,
	input: SettleInput,
	clock: Clock,
	context: Context,
): Promise<void> {
	const summary = input.result.summary?.trim();
	if (!summary) {
		return;
	}
	const seq = await findReviewSeqForOp(host, input, context);
	if (seq !== undefined) {
		await saveReviewFindings(host.harness, input.instanceId, seq, [summary], clock, context);
	}
}

async function findReviewSeqForOp(host: PetrusHost, input: SettleInput, context: Context): Promise<number | undefined> {
	const snap = await host.snapshot(input.instanceId, context);
	const op = snap?.pendingOps.find((item) => item.operationId === input.operationId);
	if (op?.transition !== "review.review") {
		return undefined;
	}
	return parseReviewWorkBinding(op.binding)?.c;
}

/**
 * Opens a `@petrus/host` instance pre-wired with `pr-readiness` local Git ingress, durable review-finding
 * continuity via `ArtifactStore`, and offline snapshot CI + idempotent publish shell runners.
 */
export async function openReadinessHost(
	options: OpenReadinessHostOptions,
	context: Context = BACKGROUND_CONTEXT,
): Promise<PetrusHost> {
	const holder: HostHolder = { host: undefined };
	const agentPort = createReviewMemoryAgentPort(options.agentPort, () => holder.host?.harness);
	const host = await openPetrusHost(
		{
			...optionalStorageOptions(options),
			...optionalHostCallbacks(options),
			clock: options.clock,
			setTimer: options.setTimer,
			nonce: options.nonce,
			policy: definitionOrder,
			agentPort,
			shellRunner: buildShellRunner(options, holder),
			ingressRegistry: createReadinessIngressRegistry(),
		},
		context,
	);
	holder.host = host;
	return {
		...host,
		settle: async (input, settleContext = BACKGROUND_CONTEXT) => {
			await persistReviewSummaryIfPresent(host, input, options.clock, settleContext);
			return host.settle(input, settleContext);
		},
	};
}

/** Result of deploying `workflow.toml` and starting a fresh `pr-readiness` workflow instance. */
export type StartedReadinessWorkflow = {
	readonly deployed: DeployWorkflowResult;
	readonly started: StartInstanceResult;
};

/** Deploys `workflow.toml` (with optional overrides) and starts one `pr-readiness` instance. */
export async function deployAndStartReadiness(
	host: PetrusHost,
	options: ReadinessManifestOptions = {},
	context: Context = BACKGROUND_CONTEXT,
): Promise<StartedReadinessWorkflow> {
	const input = loadReadinessManifest(options);
	const deployed = await host.deploy(input, context);
	const started = await host.start(
		{
			workflowId: deployed.workflowId,
			versionId: deployed.versionId,
		},
		context,
	);
	return { deployed, started };
}
