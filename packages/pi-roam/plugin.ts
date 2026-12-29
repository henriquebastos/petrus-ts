import { method, obj, opt, plugin, Session, SessionId, str } from "@earendil-works/pi-roam/v1";
/** Session-local identity shared by the facets. */
export const petrus = plugin("henriquebastos.petrus");
/** Session viewers can see progress. Only people with Send can operate the live run. */
export const Console = petrus.remote("console", {
	version: 1,
	params: { session: SessionId },
	hostAddress: ({ session }) => Session({ session }),
	admission: obj({}),
	methods: {
		list: method(obj({}), str()),
		inspect: method(obj({ run: str() }), str()),
		act: method(obj({ run: str(), operation: str(), action: str(), variant: opt(str()), note: opt(str()) }), str()),
	},
	ticks: { read: { gives: ["list", "inspect"] }, send: { gives: ["act"] } },
});
