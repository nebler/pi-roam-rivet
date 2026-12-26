// What the plugin's server, its page and the chats' workers share.
import { bool, bytes, editor, method, obj, oneOf, opt, Server, type Static, str, WorkspaceId } from "@earendil-works/pi-roam/v1";
import { Machine, MachineId } from "@earendil-works/pi-roam/v1/environments";
import { PART } from "./computer/client.ts";
import { rivetComputerPlugin } from "./plugin.ts";

export const State = oneOf("awake", "asleep", "starting", "new", "unknown");
export type State = Static<typeof State>;

/** The machine you can pick in Roam. Its actor's key is its id. */
export const RivetComputer = rivetComputerPlugin.thing("machine", {
	implements: Machine,
	version: 1,
	make: { atLeast: editor, for: "people" },
	input: obj({}),
	state: { computer: State },
	ticks: {},
});

const Stream = obj({ stream: str() });

/** How a chat reaches its computer: through Roam's server, which checks that the chat's agent may work on it. */
export const Relay = rivetComputerPlugin.remote("relay", {
	version: 1,
	params: { workspace: WorkspaceId, machine: MachineId },
	hostAddress: () => Server(),
	admission: obj({}),
	methods: {
		/** The answer's whole body. For a command or a big answer there is none: it comes as the stream of that name. */
		call: method(obj({ op: str(), body: bytes({ max: PART + 64 * 1024 }), stream: str() }), obj({ ok: bool(), body: opt(bytes()) })),
		/** The stream's next bytes, or nothing at its end. */
		next: method(Stream, obj({ chunk: opt(bytes()) })),
		stop: method(Stream),
	},
});
