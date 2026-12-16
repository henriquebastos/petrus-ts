import type { IngressExtension, IngressRegistry } from "../ingress.ts";
import { createIngressRegistry } from "../ingress.ts";
import { fsWatchIngress } from "./fs-watch.ts";
import { gitLocalIngress } from "./git-local.ts";
import { webhookHttpIngress } from "./webhook-http.ts";

/** Built-in edge ingress sensors shipped with `@petrus/host`. */
export const builtinIngressSensors: readonly IngressExtension[] = [fsWatchIngress, webhookHttpIngress, gitLocalIngress];

/** Creates an immutable `IngressRegistry` pre-populated with `fs.watch`, `webhook.http`, and `git.local`. */
export function createDefaultIngressRegistry(): IngressRegistry {
	return createIngressRegistry(builtinIngressSensors);
}
