import type { ReactElement } from "react";
import { useEffect, useRef, useState } from "react";
import type { Recording, ViewFrame } from "@petrus/net-view-model";
import { readRecording } from "@petrus/net-view-model";
import type { ControlApi, RevisionChoices } from "./api.ts";

type SeekProps = {
	readonly api: ControlApi;
	readonly instanceId: number;
	readonly recording: Recording;
	readonly selected: ViewFrame | undefined;
	readonly select: (frame: ViewFrame | undefined) => void;
	readonly report: (error: string) => void;
};

function checkedFrame(recording: Recording, value: unknown, seq: number): ViewFrame {
	const frame = readRecording({ ...recording, frames: [value] }).frames[0];
	if (frame?.seq !== seq || frame.graphVersion !== recording.graphVersion) {
		throw new Error("The host returned a different revision or graph version.");
	}
	return frame;
}

/** Reads one persisted revision without changing the live subscription. */
export function RevisionSeek({ api, instanceId, recording, selected, select, report }: SeekProps): ReactElement {
	const [text, setText] = useState("");
	const request = useRef(0);
	useEffect(
		() => () => {
			request.current++;
		},
		[],
	);
	async function seek(seq: number): Promise<void> {
		const ticket = ++request.current;
		const result = await api.readFrame(instanceId, seq);
		if (ticket !== request.current) return;
		if (!result.ok) {
			report(result.error);
			return;
		}
		try {
			select(checkedFrame(recording, result.value, seq));
		} catch (error) {
			report(String(error));
		}
	}
	const seq = Number(text);
	return (
		<>
			<RevisionList api={api} instanceId={instanceId} report={report} choose={setText} />
			<input
				type="number"
				aria-label="Revision sequence"
				placeholder="Revision"
				min={1}
				value={text}
				onChange={(event) => {
					setText(event.target.value);
				}}
			/>
			<button
				type="button"
				className="header-button"
				disabled={!Number.isSafeInteger(seq) || seq < 1}
				onClick={() => {
					void seek(seq);
				}}
			>
				Go to revision
			</button>
			{selected !== undefined && (
				<button
					type="button"
					className="header-button"
					onClick={() => {
						request.current++;
						select(undefined);
					}}
				>
					Back to live
				</button>
			)}
		</>
	);
}

function RevisionList({
	api,
	instanceId,
	report,
	choose,
}: Pick<SeekProps, "api" | "instanceId" | "report"> & { readonly choose: (text: string) => void }): ReactElement {
	const [page, setPage] = useState<RevisionChoices>();
	const [loading, setLoading] = useState(false);
	async function load(afterSeq: number): Promise<void> {
		setLoading(true);
		const result = await api.listRevisions(instanceId, afterSeq);
		setLoading(false);
		if (result.ok) setPage(result.value);
		else report(result.error);
	}
	const next = page?.nextAfterSeq;
	return (
		<>
			<button
				type="button"
				className="header-button"
				disabled={loading}
				onClick={() => {
					void load(next ?? 0);
				}}
			>
				{next === undefined ? "List revisions" : "Next revisions"}
			</button>
			{page !== undefined && (
				<select
					aria-label="Stored revisions"
					value=""
					onChange={(event) => {
						choose(event.target.value);
					}}
				>
					<option value="" disabled>
						Choose revision
					</option>
					{page.entries.map(({ seq }) => (
						<option key={seq} value={seq}>
							Revision {seq}
						</option>
					))}
				</select>
			)}
		</>
	);
}
