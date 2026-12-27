import type { Context } from "@earendil-works/chord/context";
import type { Harness } from "@earendil-works/pi-durable";
import { deliverScopedInTx, hostIntegrationScope } from "@petrus/host";
import type { NetInstance } from "@petrus/runtime";
import type { Delivery } from "./deliveries.ts";
import { toBatch } from "./deliveries.ts";

export type Handled =
	| { readonly kind: "handled"; readonly requestId: string; readonly status: "applied" | "repeated" }
	| { readonly kind: "ignored"; readonly reason: string };

type Host = { readonly instance: NetInstance; readonly harness: Harness };

/** Commit the GitHub receipt and the source firing together. Durable tasks answer comments later. */
export async function handleDelivery(
	{ harness, instance }: Host,
	delivery: Delivery,
	context: Context,
): Promise<Handled> {
	const translated = toBatch(delivery);
	if (translated.kind === "ignored") {
		return translated;
	}
	const { requestId, events } = translated.batch;
	const request = { integration: hostIntegrationScope("github"), deliveryKey: requestId, events };
	const receipt = await harness.commit(
		(tx) => deliverScopedInTx(tx, instance.conversationId, instance, request),
		context,
	);
	return { kind: "handled", requestId, status: receipt.kind };
}
