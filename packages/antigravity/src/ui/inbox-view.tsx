import type { ReactElement, ReactNode } from "react";
import { useState } from "react";
import type { ClockText } from "@petrus/net-viewer-react";
import { OpenChatButton } from "./bridge-buttons.tsx";
import { choicesOf, suggestedCeiling } from "./pending.ts";
import type { Bridge } from "./seams.ts";
import type { Commands } from "./use-panel-data.ts";
import type { ApiResult, WireAlert, WireFaultedOp, WireInbox, WirePausedBudget, WirePendingOp } from "./wire.ts";

/** What every card of the inbox needs besides its item. */
export type CardContext = {
	readonly commands: Commands;
	readonly bridge: Bridge;
	readonly clock: ClockText;
	readonly report: (error: string) => void;
};

function Section({
	title,
	count,
	children,
}: {
	readonly title: string;
	readonly count: number;
	readonly children: ReactNode;
}): ReactElement | null {
	if (count === 0) return null;
	return (
		<section className="inbox-section" aria-label={title}>
			<h2>
				{title} <span className="count">{count}</span>
			</h2>
			<ul className="cards">{children}</ul>
		</section>
	);
}

function CardHeader({
	transition,
	instanceId,
	workflowId,
	tag,
}: {
	readonly transition: string;
	readonly instanceId: number;
	readonly workflowId?: string | undefined;
	readonly tag: string;
}): ReactElement {
	return (
		<header className="card-header">
			<strong>{transition}</strong>
			<span className="muted">
				{workflowId} #{instanceId}
			</span>
			<span className="tag">{tag}</span>
		</header>
	);
}

function AbortButton({
	operation,
	commands,
}: {
	readonly operation: { readonly instanceId: number; readonly operationId: string };
	readonly commands: Commands;
}): ReactElement {
	return (
		<button
			type="button"
			className="action-button action-danger"
			onClick={() => {
				commands.abort({ instanceId: operation.instanceId, operationId: operation.operationId });
			}}
		>
			Abort
		</button>
	);
}

function Prompt({ text }: { readonly text: string | undefined }): ReactElement | null {
	return text === undefined ? null : <p className="prompt">{text}</p>;
}

function DecisionCard({
	operation,
	context,
}: {
	readonly operation: WirePendingOp;
	readonly context: CardContext;
}): ReactElement {
	const [note, setNote] = useState("");
	function decide(variant: string): void {
		const trimmed = note.trim();
		context.commands.decide({
			instanceId: operation.instanceId,
			operationId: operation.operationId,
			decision: { variant, note: trimmed === "" ? undefined : trimmed },
		});
		setNote("");
	}
	return (
		<li className="card" aria-label={`Decision ${operation.operationId}`}>
			<CardHeader {...operation} tag={`since ${context.clock(operation.createdAt)}`} />
			<Prompt text={operation.prompt} />
			<textarea
				rows={2}
				aria-label={`Note for ${operation.operationId}`}
				placeholder="Optional note"
				value={note}
				onChange={(event) => {
					setNote(event.target.value);
				}}
			/>
			<div className="actions">
				{choicesOf(operation).map((choice) => (
					<button
						key={choice.variant}
						type="button"
						className="action-button action-primary"
						title={choice.description}
						onClick={() => {
							decide(choice.variant);
						}}
					>
						{choice.label}
					</button>
				))}
				<AbortButton operation={operation} commands={context.commands} />
			</div>
		</li>
	);
}

function WorkCard({
	operation,
	context,
}: {
	readonly operation: WirePendingOp;
	readonly context: CardContext;
}): ReactElement {
	return (
		<li className="card" aria-label={`Operation ${operation.operationId}`}>
			<CardHeader {...operation} tag={operation.kind} />
			<Prompt text={operation.prompt} />
			<div className="actions">
				<OpenChatButton bridge={context.bridge} conversationId={operation.conversationId} />
				<AbortButton operation={operation} commands={context.commands} />
			</div>
		</li>
	);
}

/** The operator's value for a resolution is JSON text; text that is no JSON is reported, not sent. */
function parseJsonValue(text: string): ApiResult<unknown> {
	try {
		const value: unknown = JSON.parse(text);
		return { ok: true, value };
	} catch (error) {
		return { ok: false, error: `The value is not JSON: ${String(error)}` };
	}
}

/** A select when the host named the variants of the faulted operation; else the operator types one. */
function VariantField({
	operationId,
	variants,
	variant,
	onVariant,
}: {
	readonly operationId: string;
	readonly variants: readonly string[];
	readonly variant: string;
	readonly onVariant: (variant: string) => void;
}): ReactElement {
	const label = `Variant for ${operationId}`;
	if (variants.length === 0) {
		return (
			<input
				aria-label={label}
				placeholder="variant"
				value={variant}
				onChange={(event) => {
					onVariant(event.target.value);
				}}
			/>
		);
	}
	return (
		<select
			aria-label={label}
			value={variant}
			onChange={(event) => {
				onVariant(event.target.value);
			}}
		>
			{variants.map((name) => (
				<option key={name}>{name}</option>
			))}
		</select>
	);
}

function FaultedCard({
	operation,
	context,
}: {
	readonly operation: WireFaultedOp;
	readonly context: CardContext;
}): ReactElement {
	const variants = operation.allowedVariants ?? [];
	const [variant, setVariant] = useState(variants[0] ?? "");
	const [value, setValue] = useState("null");
	function resolve(): void {
		const parsed = parseJsonValue(value);
		if (!parsed.ok) {
			context.report(parsed.error);
			return;
		}
		context.commands.resolve({
			instanceId: operation.instanceId,
			operationId: operation.operationId,
			result: { variant: variant.trim(), value: parsed.value },
		});
	}
	return (
		<li className="card" aria-label={`Faulted ${operation.operationId}`}>
			<CardHeader {...operation} tag="faulted" />
			<pre className="binding">{JSON.stringify(operation.binding)}</pre>
			<VariantField
				operationId={operation.operationId}
				variants={variants}
				variant={variant}
				onVariant={setVariant}
			/>
			<textarea
				rows={2}
				aria-label={`Value for ${operation.operationId}`}
				value={value}
				onChange={(event) => {
					setValue(event.target.value);
				}}
			/>
			<div className="actions">
				<button
					type="button"
					className="action-button action-primary"
					disabled={variant.trim() === ""}
					onClick={resolve}
				>
					Resolve
				</button>
				<AbortButton operation={operation} commands={context.commands} />
			</div>
		</li>
	);
}

function BudgetCard({
	paused,
	context,
}: {
	readonly paused: WirePausedBudget;
	readonly context: CardContext;
}): ReactElement {
	const [ceiling, setCeiling] = useState(String(suggestedCeiling(paused.budget)));
	const wanted = Number(ceiling);
	const valid = Number.isInteger(wanted) && wanted > paused.budget.ceiling;
	return (
		<li className="card" aria-label={`Paused budget #${String(paused.instanceId)}`}>
			<header className="card-header">
				<strong>
					{paused.workflowId} #{paused.instanceId}
				</strong>
				<span className="tag">
					{paused.budget.used} / {paused.budget.ceiling} starts used
				</span>
			</header>
			<input
				type="number"
				aria-label={`New ceiling for #${String(paused.instanceId)}`}
				value={ceiling}
				onChange={(event) => {
					setCeiling(event.target.value);
				}}
			/>
			<div className="actions">
				<button
					type="button"
					className="action-button action-primary"
					disabled={!valid}
					onClick={() => {
						context.commands.raiseStartLimit({ instanceId: paused.instanceId, ceiling: wanted });
					}}
				>
					Raise start limit
				</button>
			</div>
		</li>
	);
}

function AlertCard({ alert, context }: { readonly alert: WireAlert; readonly context: CardContext }): ReactElement {
	return (
		<li className="card" aria-label={`Alert ${alert.conversationId}`}>
			<header className="card-header">
				<strong>{alert.reason}</strong>
				<span className="muted">{context.clock(alert.at)}</span>
			</header>
			<p className="muted">
				Conversation {alert.conversationId} holds {alert.operationIds.join(", ")}
			</p>
			<div className="actions">
				<OpenChatButton bridge={context.bridge} conversationId={alert.conversationId} />
			</div>
		</li>
	);
}

/** How many items wait for the operator: the badge of the Needs You tab. */
export function inboxCount(inbox: WireInbox, alerts: readonly WireAlert[]): number {
	return inbox.pendingOps.length + inbox.faultedOps.length + inbox.pausedBudgets.length + alerts.length;
}

/**
 * Needs You: what waits for the operator. Human decisions, operations at work (with their chat), faulted
 * operations to resolve or abort, paused start budgets, and the Stop-hook alerts.
 */
export function InboxView({
	inbox,
	alerts,
	context,
}: {
	readonly inbox: WireInbox;
	readonly alerts: readonly WireAlert[];
	readonly context: CardContext;
}): ReactElement {
	const human = inbox.pendingOps.filter((operation) => operation.kind === "human");
	const working = inbox.pendingOps.filter((operation) => operation.kind !== "human");
	if (inboxCount(inbox, alerts) === 0) return <p className="empty">Nothing needs you.</p>;
	return (
		<div className="inbox">
			<Section title="Decisions" count={human.length}>
				{human.map((operation) => (
					<DecisionCard
						key={`${String(operation.instanceId)}:${operation.operationId}`}
						operation={operation}
						context={context}
					/>
				))}
			</Section>
			<Section title="At work" count={working.length}>
				{working.map((operation) => (
					<WorkCard
						key={`${String(operation.instanceId)}:${operation.operationId}`}
						operation={operation}
						context={context}
					/>
				))}
			</Section>
			<Section title="Faulted" count={inbox.faultedOps.length}>
				{inbox.faultedOps.map((operation) => (
					<FaultedCard
						key={`${String(operation.instanceId)}:${operation.operationId}`}
						operation={operation}
						context={context}
					/>
				))}
			</Section>
			<Section title="Paused budgets" count={inbox.pausedBudgets.length}>
				{inbox.pausedBudgets.map((paused) => (
					<BudgetCard key={String(paused.instanceId)} paused={paused} context={context} />
				))}
			</Section>
			<Section title="Stop-hook alerts" count={alerts.length}>
				{alerts.map((alert) => (
					<AlertCard
						key={`${alert.conversationId}@${String(alert.at)}:${alert.operationIds.join(",")}`}
						alert={alert}
						context={context}
					/>
				))}
			</Section>
		</div>
	);
}
