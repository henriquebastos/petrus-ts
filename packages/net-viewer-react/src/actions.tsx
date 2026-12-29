import type { ReactElement, ReactNode } from "react";
import { useState } from "react";
import type { ViewFrame, ViewNode } from "@petrus/net-view-model";
import type { ClockText } from "./clock-text.ts";

/** Visual state of an in-flight or blocked operation shown on a node or in the rail. */
export type PendingOperationStatus = "pending" | "running" | "faulted" | "paused";

/** One selectable choice of a pending human decision or operator resolution, supplied by the host. */
export type DecisionChoice = {
	readonly variant: string;
	readonly label: string;
	readonly description?: string | undefined;
};

/**
 * Pure display description of an in-flight or blocked operation on a node (a transition or its busy place).
 * The viewer never runs or settles operations; it renders badges and forwards host callbacks.
 */
export type PendingOperation = {
	readonly id: string;
	/** The display name or graph id of the transition or place this operation belongs to. */
	readonly node: string;
	/** Host-defined driver or operation kind, such as `"human"`, `"agent"`, `"shell"`, or `"delay"`. */
	readonly kind: string;
	/** Visual badge state. Defaults to `"pending"`. */
	readonly status?: PendingOperationStatus | undefined;
	/** False when this specific operation cannot be cancelled by the host. */
	readonly abortable?: boolean | undefined;
	readonly label?: string | undefined;
	readonly prompt?: string | undefined;
	/** Choices offered to the reader when a human decision or resolution picks a variant. */
	readonly options?: readonly DecisionChoice[] | undefined;
	/** Optional external conversation id for a host "Open chat" trigger. */
	readonly conversationId?: string | undefined;
	readonly createdAt?: number | undefined;
	readonly deadlineAt?: number | undefined;
};

/** Submitted when the reader chooses a decision variant for a pending operation. */
export type DecisionSubmission = {
	readonly operationId: string;
	readonly variant: string;
	readonly note?: string | undefined;
};

/** Submitted when the reader resolves a faulted operation. */
export type OperationResolution = {
	readonly operationId: string;
	readonly variant?: string | undefined;
	readonly note?: string | undefined;
};

/** Submitted when the reader injects a token value into a selected place. */
export type TokenInjection = {
	readonly place: string;
	/** Raw text entered by the reader; the host parses and validates it. */
	readonly value: string;
};

/** Context passed to a host's `nodeActions` render slot in `NodeInspector`. */
export type NodeActionContext = {
	readonly node: ViewNode;
	readonly frame: ViewFrame;
	readonly pending: readonly PendingOperation[];
};

/**
 * Optional host callbacks that turn the viewer into an interactive control surface without coupling it to a runtime.
 * Each callback is optional: the viewer renders a control only when the host supplies its handler.
 */
export type ViewerActions = {
	readonly onDecide?: ((decision: DecisionSubmission) => void) | undefined;
	readonly onAbort?: ((operationId: string) => void) | undefined;
	readonly onResolve?: ((resolution: OperationResolution) => void) | undefined;
	readonly onInject?: ((injection: TokenInjection) => void) | undefined;
	readonly onRaiseStartLimit?: (() => void) | undefined;
	readonly onOpenConversation?: ((conversationId: string) => void) | undefined;
};

const statusRank: Readonly<Record<PendingOperationStatus, number>> = {
	running: 1,
	pending: 2,
	paused: 3,
	faulted: 4,
};

/** A graph ID takes precedence even if another node uses it as a display name. */
export function pendingForNode(
	operations: readonly PendingOperation[] | undefined,
	node: Pick<ViewNode, "id" | "name">,
	ids: ReadonlySet<string>,
): readonly PendingOperation[] {
	return (operations ?? []).filter(({ node: target }) =>
		ids.has(target) ? target === node.id : target === node.name,
	);
}

function highestStatus(
	current: PendingOperationStatus | undefined,
	next: PendingOperationStatus,
): PendingOperationStatus {
	if (current === undefined) return next;
	return statusRank[next] > statusRank[current] ? next : current;
}

/** Counts a node's operations and picks the most urgent status among them. */
export function pendingSummaryFor(matching: readonly PendingOperation[]): {
	readonly count: number;
	readonly status: PendingOperationStatus | undefined;
} {
	const status = matching.reduce<PendingOperationStatus | undefined>(
		(best, operation) => highestStatus(best, operation.status ?? "pending"),
		undefined,
	);
	return { count: matching.length, status };
}

function ChoiceForm({
	operationId,
	noteLabel,
	options,
	onSubmit,
}: {
	readonly operationId: string;
	readonly noteLabel: string;
	readonly options: readonly DecisionChoice[];
	readonly onSubmit: (variant: string, note: string | undefined) => void;
}): ReactElement {
	const [note, setNote] = useState("");
	function submit(variant: string): void {
		const trimmed = note.trim();
		onSubmit(variant, trimmed === "" ? undefined : trimmed);
		setNote("");
	}
	return (
		<div className="choice-form">
			<textarea
				className="action-note"
				rows={2}
				aria-label={`${noteLabel} for ${operationId}`}
				placeholder="Optional note"
				value={note}
				onChange={(event) => {
					setNote(event.target.value);
				}}
			/>
			<div className="action-buttons">
				{options.map((option) => (
					<button
						key={option.variant}
						type="button"
						className="action-button action-primary"
						title={option.description}
						onClick={() => {
							submit(option.variant);
						}}
					>
						{option.label}
					</button>
				))}
			</div>
		</div>
	);
}

function OperationMeta({
	createdAt,
	deadlineAt,
	clock,
}: {
	readonly createdAt: number | undefined;
	readonly deadlineAt: number | undefined;
	readonly clock: ClockText;
}): ReactElement | null {
	if (createdAt === undefined && deadlineAt === undefined) return null;
	return (
		<div className="pending-meta">
			{createdAt !== undefined && <span>Started {clock(createdAt)}</span>}
			{deadlineAt !== undefined && <span>Due {clock(deadlineAt)}</span>}
		</div>
	);
}

function ResolveControls({
	operation,
	onResolve,
}: {
	readonly operation: PendingOperation;
	readonly onResolve: (resolution: OperationResolution) => void;
}): ReactElement {
	const options = operation.options ?? [];
	if (options.length === 0) {
		return (
			<div className="action-buttons">
				<button
					type="button"
					className="action-button action-primary"
					onClick={() => {
						onResolve({ operationId: operation.id });
					}}
				>
					Resolve
				</button>
			</div>
		);
	}
	return (
		<ChoiceForm
			operationId={operation.id}
			noteLabel="Resolution note"
			options={options}
			onSubmit={(variant, note) => {
				onResolve(
					note === undefined
						? { operationId: operation.id, variant }
						: { operationId: operation.id, variant, note },
				);
			}}
		/>
	);
}

function DecisionControls({
	operation,
	onDecide,
}: {
	readonly operation: PendingOperation;
	readonly onDecide: (decision: DecisionSubmission) => void;
}): ReactElement | null {
	const options = operation.options ?? [];
	if (options.length === 0) return null;
	return (
		<ChoiceForm
			operationId={operation.id}
			noteLabel="Decision note"
			options={options}
			onSubmit={(variant, note) => {
				onDecide(
					note === undefined
						? { operationId: operation.id, variant }
						: { operationId: operation.id, variant, note },
				);
			}}
		/>
	);
}

function OperationChoices({
	operation,
	status,
	actions,
}: {
	readonly operation: PendingOperation;
	readonly status: PendingOperationStatus;
	readonly actions: ViewerActions | undefined;
}): ReactElement | null {
	if (actions === undefined) return null;
	if (status === "faulted") {
		return actions.onResolve === undefined ? null : (
			<ResolveControls operation={operation} onResolve={actions.onResolve} />
		);
	}
	return actions.onDecide === undefined ? null : (
		<DecisionControls operation={operation} onDecide={actions.onDecide} />
	);
}

function openChatTrigger(
	conversationId: string | undefined,
	onOpen: ((conversationId: string) => void) | undefined,
): (() => void) | undefined {
	if (conversationId === undefined || onOpen === undefined) return undefined;
	return () => {
		onOpen(conversationId);
	};
}

function abortTrigger(
	operation: PendingOperation,
	status: PendingOperationStatus,
	onAbort: ((operationId: string) => void) | undefined,
): (() => void) | undefined {
	if (operation.abortable === false || status === "faulted" || onAbort === undefined) return undefined;
	return () => {
		onAbort(operation.id);
	};
}

function ActionButton({
	label,
	className,
	onClick,
}: {
	readonly label: string;
	readonly className: string;
	readonly onClick: (() => void) | undefined;
}): ReactElement | null {
	if (onClick === undefined) return null;
	return (
		<button type="button" className={className} onClick={onClick}>
			{label}
		</button>
	);
}

function OperationFooter({
	operation,
	status,
	actions,
}: {
	readonly operation: PendingOperation;
	readonly status: PendingOperationStatus;
	readonly actions: ViewerActions | undefined;
}): ReactElement | null {
	if (actions === undefined) return null;
	const openChat = openChatTrigger(operation.conversationId, actions.onOpenConversation);
	const abort = abortTrigger(operation, status, actions.onAbort);
	if (openChat === undefined && abort === undefined) return null;
	return (
		<div className="action-buttons">
			<ActionButton label="Open chat" className="action-button" onClick={openChat} />
			<ActionButton label="Abort" className="action-button action-danger" onClick={abort} />
		</div>
	);
}

function PendingOperationCard({
	operation,
	clock,
	actions,
	onSelectNode,
}: {
	readonly operation: PendingOperation;
	readonly clock: ClockText;
	readonly actions: ViewerActions | undefined;
	readonly onSelectNode: ((target: string) => void) | undefined;
}): ReactElement {
	const status = operation.status ?? "pending";
	return (
		<li className="pending-card" data-status={status}>
			<div className="pending-header">
				<span className="pending-kind" data-status={status}>
					{operation.label ?? operation.kind}
				</span>
				{onSelectNode === undefined ? (
					<span className="pending-node">{operation.node}</span>
				) : (
					<button
						type="button"
						className="focus-name"
						title={`Select ${operation.node}`}
						onClick={() => {
							onSelectNode(operation.node);
						}}
					>
						{operation.node}
					</button>
				)}
				<span className="pending-status" data-status={status}>
					{status}
				</span>
			</div>
			<OperationMeta createdAt={operation.createdAt} deadlineAt={operation.deadlineAt} clock={clock} />
			{operation.prompt && <p className="pending-prompt">{operation.prompt}</p>}
			<OperationChoices operation={operation} status={status} actions={actions} />
			<OperationFooter operation={operation} status={status} actions={actions} />
		</li>
	);
}

/** Renders pending operations with optional host action triggers (decisions, resolution, abort, open chat). */
export function PendingOperationList({
	operations,
	clock,
	actions,
	onSelectNode,
	label,
	emptyText,
}: {
	readonly operations: readonly PendingOperation[];
	readonly clock: ClockText;
	readonly actions: ViewerActions | undefined;
	readonly onSelectNode?: ((target: string) => void) | undefined;
	readonly label: string;
	readonly emptyText?: string | undefined;
}): ReactElement | null {
	if (operations.length === 0) {
		return emptyText === undefined ? null : <p className="empty log-empty">{emptyText}</p>;
	}
	return (
		<ol className="pending-list" aria-label={label}>
			{operations.map((operation) => (
				<PendingOperationCard
					key={operation.id}
					operation={operation}
					clock={clock}
					actions={actions}
					onSelectNode={onSelectNode}
				/>
			))}
		</ol>
	);
}

/** Pure-display token injection form for a selected place. Mount with `key={node.id}` so switching places resets it. */
export function TokenInjectForm({
	place,
	onInject,
}: {
	readonly place: string;
	readonly onInject: (injection: TokenInjection) => void;
}): ReactElement {
	const [value, setValue] = useState("");
	const empty = value.trim() === "";
	return (
		<form
			className="inject-form"
			aria-label={`Inject token into ${place}`}
			onSubmit={(event) => {
				event.preventDefault();
				if (empty) return;
				onInject({ place, value });
				setValue("");
			}}
		>
			<label htmlFor={`inject-value-${place}`}>Inject token</label>
			<textarea
				id={`inject-value-${place}`}
				className="inject-input"
				rows={2}
				placeholder="Token value (e.g. JSON)"
				value={value}
				onChange={(event) => {
					setValue(event.target.value);
				}}
			/>
			<div className="action-buttons">
				<button type="submit" className="action-button action-primary" disabled={empty}>
					Inject token
				</button>
			</div>
		</form>
	);
}

/** Optional rail-level action bar for `onRaiseStartLimit` and custom host `railActions`. */
export function RailActionsBar({
	railActions,
	onRaiseStartLimit,
}: {
	readonly railActions: ReactNode;
	readonly onRaiseStartLimit: (() => void) | undefined;
}): ReactElement | null {
	if (railActions === undefined && onRaiseStartLimit === undefined) return null;
	return (
		<section className="rail-actions" aria-label="Rail actions">
			{onRaiseStartLimit !== undefined && (
				<button type="button" className="action-button action-primary" onClick={onRaiseStartLimit}>
					Raise start limit
				</button>
			)}
			{railActions}
		</section>
	);
}
