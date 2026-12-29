import type { SessionId } from "@earendil-works/pi-roam/v1";
import { defineFacet, Translations } from "@earendil-works/pi-roam/v1";
import {
	ErrorLine,
	InfoIcon,
	NotAvailable,
	PageConnection,
	plugin,
	thingPage,
	useAction,
	useHeld,
	useRegistry,
} from "@earendil-works/pi-roam/v1/web";
import type { SidePartProps } from "@earendil-works/pi-roam/v1/web/transcript";
import { SessionParts, sidePart } from "@earendil-works/pi-roam/v1/web/transcript";
import type { ReactElement } from "react";
import { Console, petrus } from "./plugin.ts";
import { SharedRun, shareTranslations } from "./sharing.ts";
import { Connection, ConsoleView } from "./web/session.tsx";
import { Sharing } from "./web/sharing.tsx";

const messages = petrus.messages({ en: { title: "Petrus" }, de: { title: "Petrus" } });
const token = plugin("henriquebastos.petrus").sidePart<undefined>("net");

function SessionPane({ session }: SidePartProps<undefined>): ReactElement {
	const connection = useRegistry(PageConnection);
	return (
		<Connection state={connection}>
			<SessionConsole key={session} session={session} />
		</Connection>
	);
}

function SessionConsole({ session }: { readonly session: SessionId }): ReactElement {
	const hold = useHeld(Console, { session }, []);
	const owner = hold.kind === "ready" ? hold.held : undefined;
	const reads = useAction(owner);
	const writes = useAction(owner);
	return (
		<ConsoleView
			hold={hold}
			reads={reads}
			writes={writes}
			unavailable={<NotAvailable />}
			failed={(error) => <ErrorLine text={error} />}
			sharing={(run) => <Sharing session={session} run={run} />}
		/>
	);
}

const facet = defineFacet((_host, self) => {
	thingPage(self, SharedRun);
	self.contribute(Translations, [...messages.translations, ...shareTranslations]);
	self.contribute(SessionParts, [
		sidePart({
			token,
			title: messages.message("title"),
			icon: InfoIcon,
			component: SessionPane,
			placement: "beside",
		}),
	]);
});
export { facet as default };
