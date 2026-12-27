import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import type { JsonValue } from "@earendil-works/chord/json";
import type { Schema } from "@earendil-works/pi-schema";
import { compile, obj, opt, str } from "@earendil-works/pi-schema";
import { transitionId } from "@petrus/petri-net";
import type {
	IngressEmit,
	IngressEnv,
	IngressExtension,
	IngressHandle,
	WebhookRequest,
	WebhookResponse,
} from "../ingress.ts";
import { defineIngress } from "../ingress.ts";
import { jsonValueSchema, parseValidatedJson } from "../rpc-schemas.ts";

/** Configuration for the built-in `webhook.http` edge ingress sensor. */
export type WebhookHttpSensorConfig = {
	readonly path: string;
	readonly source: string;
	readonly variant?: string;
	readonly secret?: string;
	readonly signatureHeader?: string;
	readonly signaturePrefix?: string;
	readonly requestIdHeader?: string;
	readonly requestIdField?: string;
};

/** Closed `pi-schema` for `webhook.http` sensor configuration. */
export const webhookHttpConfigSchema: Schema<WebhookHttpSensorConfig> = obj({
	path: str({ minLength: 1 }),
	source: str({ minLength: 1 }),
	variant: opt(str({ minLength: 1 })),
	secret: opt(str({ minLength: 1 })),
	signatureHeader: opt(str({ minLength: 1 })),
	signaturePrefix: opt(str()),
	requestIdHeader: opt(str({ minLength: 1 })),
	requestIdField: opt(str({ minLength: 1 })),
});

const validateJsonPayload = compile(jsonValueSchema);

/**
 * Loopback HTTP webhook ingress sensor (`webhook.http`) with optional constant-time HMAC-SHA256
 * verification and deterministic `requestId` extraction.
 */
export const webhookHttpIngress: IngressExtension = defineIngress({
	kind: "webhook.http",
	configSchema: webhookHttpConfigSchema,
	start: (config, emit, env) => startWebhookSensor(config, emit, env),
});

/** Computes the expected `sha256=<hex>` HMAC signature for a raw webhook payload. */
export function signWebhookPayload(secret: string, rawBody: Buffer, prefix = "sha256="): string {
	const digest = createHmac("sha256", secret).update(rawBody).digest("hex");
	return `${prefix}${digest}`;
}

function startWebhookSensor(config: WebhookHttpSensorConfig, emit: IngressEmit, env: IngressEnv): IngressHandle {
	if (env.registerWebhook === undefined) {
		throw new Error("webhook.http ingress requires registerWebhook in IngressEnv");
	}
	const unregister = env.registerWebhook(config.path, (request) => handleWebhook(config, request, emit));
	return {
		stop: () => {
			unregister();
			return Promise.resolve();
		},
	};
}

async function handleWebhook(
	config: WebhookHttpSensorConfig,
	request: WebhookRequest,
	emit: IngressEmit,
): Promise<WebhookResponse> {
	if (config.secret !== undefined && !verifyWebhookSignature(config, request)) {
		return { status: 401, body: { ok: false, error: "invalid webhook signature" } };
	}
	const payload = parseWebhookBody(request.rawBody);
	if (!payload.ok) {
		return { status: 400, body: { ok: false, error: payload.error } };
	}
	const requestId = extractWebhookRequestId(config, request, payload.value);
	const variant = webhookVariant(config.variant, payload.value);
	await emit({
		requestId,
		events: [{ transition: transitionId(config.source), result: { variant, value: payload.value } }],
	});
	return { status: 200, body: { ok: true, requestId } };
}

function webhookVariant(configured: string | undefined, value: JsonValue): string {
	return configured ?? (value === null ? "done" : "ok");
}

function verifyWebhookSignature(config: WebhookHttpSensorConfig, request: WebhookRequest): boolean {
	const headerName = (config.signatureHeader ?? "x-hub-signature-256").toLowerCase();
	const provided = request.headers[headerName];
	if (provided === undefined || config.secret === undefined) {
		return false;
	}
	const expected = signWebhookPayload(config.secret, request.rawBody, config.signaturePrefix ?? "sha256=");
	return constantTimeEquals(provided, expected);
}

function constantTimeEquals(leftText: string, rightText: string): boolean {
	const left = Buffer.from(leftText, "utf8");
	const right = Buffer.from(rightText, "utf8");
	return left.length === right.length && timingSafeEqual(left, right);
}

function parseWebhookBody(
	rawBody: Buffer,
): { readonly ok: true; readonly value: JsonValue } | { readonly ok: false; readonly error: string } {
	return parseValidatedJson(rawBody.toString("utf8"), validateJsonPayload, "webhook JSON");
}

function extractWebhookRequestId(config: WebhookHttpSensorConfig, request: WebhookRequest, payload: JsonValue): string {
	const fromHeader = readHeaderRequestId(config.requestIdHeader, request.headers);
	if (fromHeader !== undefined) {
		return fromHeader;
	}
	const fromField = readFieldRequestId(config.requestIdField, payload);
	if (fromField !== undefined) {
		return fromField;
	}
	const digest = createHash("sha256").update(request.rawBody).digest("hex").slice(0, 16);
	return `webhook:${config.path}:${digest}`;
}

function readHeaderRequestId(
	headerName: string | undefined,
	headers: Readonly<Record<string, string | undefined>>,
): string | undefined {
	if (headerName === undefined) {
		return undefined;
	}
	const value = headers[headerName.toLowerCase()]?.trim();
	return value !== undefined && value !== "" ? value : undefined;
}

function readFieldRequestId(fieldPath: string | undefined, payload: JsonValue): string | undefined {
	if (fieldPath === undefined) {
		return undefined;
	}
	let cursor: JsonValue | undefined = payload;
	for (const segment of fieldPath.split(".")) {
		cursor = readRecordProp(cursor, segment);
	}
	return stringifyRequestIdLeaf(cursor);
}

function stringifyRequestIdLeaf(value: JsonValue | undefined): string | undefined {
	if (typeof value === "string") {
		const trimmed = value.trim();
		return trimmed !== "" ? trimmed : undefined;
	}
	return typeof value === "number" ? String(value) : undefined;
}

function readRecordProp(value: JsonValue | undefined, key: string): JsonValue | undefined {
	return isJsonRecord(value) && Object.hasOwn(value, key) ? value[key] : undefined;
}

function isJsonRecord(value: JsonValue | undefined): value is Readonly<Record<string, JsonValue>> {
	return value !== null && value !== undefined && typeof value === "object" && !Array.isArray(value);
}
