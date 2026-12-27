// The Rivet computer on Roam's server: makes and deletes computers, follows whether they sleep, and decides who may use them.
import { join } from "node:path";
import { pluginFile } from "@earendil-works/chord/plugins";
import { allow, constant, contribute, defineFacet, deny, type FollowObserver } from "@earendil-works/pi-roam/v1";
import { MachineId } from "@earendil-works/pi-roam/v1/environments";
import { callerOfPrincipal, givesTo, ServerRuntime, thingServer } from "@earendil-works/pi-roam/v1/server";
import { machineAvailable, machineGone, MachineHosts, machineStatus } from "@earendil-works/pi-roam/v1/server/environments";
import { HOME, openComputer } from "./computer/client.ts";
import { Relay, RivetComputer, State } from "./contract.ts";
import { computerEnv, UPLOADS } from "./env.ts";
import { HostProcess } from "./host-process.ts";
import { messages } from "./messages.ts";
import { rivetComputerPlugin } from "./plugin.ts";
import { answerRelay } from "./relay.ts";

const LOOK_MS = 1000; // how often a page that shows a computer asks whether it sleeps

/** Whether a computer sleeps, asked only while somebody looks. */
const Look = rivetComputerPlugin.local("look", { version: 1, params: { machine: MachineId }, members: { computer: State } });

const allowed = allow({});
const refused = deny("rivet: the chat's agent has no Work on this computer", messages.message("noWork"));

export default defineFacet((host) => {
	const started = Promise.withResolvers<HostProcess>();

	host.serve(Look, ({ machine }, self) => ({
		computer: self.follow(async (observer: FollowObserver<unknown>, context) => {
			const rivetHost = await started.promise;
			let last = await rivetHost.state(machine);
			const timer = setInterval(async () => {
				const state = await rivetHost.state(machine);
				if (state === last) return;
				last = state;
				observer.advance({ kind: "value", value: state, ops: [["r", state]], retired: false }, context);
			}, LOOK_MS);
			return { value: last, detach: () => clearInterval(timer) };
		}),
	}));

	thingServer(host, RivetComputer, {
		policy: { restrict: {} },
		implement: ({ self, thing }) => ({
			status: machineStatus(self, thing),
			computer: self.get(Look, { machine: thing }).computer,
		}),
		// Roam tries this again until it succeeds.
		async deleted(thing, ctx) {
			await machineGone(thing, ctx);
			await (await started.promise).destroy(thing);
		},
	});

	host.serve(
		Relay,
		({ machine }, _principal, _admission, self) => {
			const { methods, close } = answerRelay(async (...call) => (await started.promise).sendTo(machine)(...call));
			self.open(async () => null, close); // closed when the chat ends or loses its Work on this computer
			return methods;
		},
		{
			admit: ({ workspace, machine }, principal, self) => {
				const caller = callerOfPrincipal(principal);
				// Only a chat's own worker, asking for its agent.
				if (principal.kind !== "worker" || caller.kind !== "agent" || workspace !== principal.session) return constant(refused);
				return self.derive([givesTo(self, workspace, caller)], ([gives]) => {
					const given = Object.hasOwn(gives, machine) ? gives[machine] : undefined;
					return given?.kind === RivetComputer.name && machineAvailable(caller, given) ? allowed : refused;
				});
			},
		},
	);

	contribute(host, rivetComputerPlugin.id("connector"), (part) => {
		const { dataDir } = part.registry(ServerRuntime).value;
		const rivetHost = new HostProcess(pluginFile("computer/host.ts"), join(dataDir, rivetComputerPlugin.name));
		started.resolve(rivetHost);
		part.open(async () => null, () => rivetHost.stop());

		part.contribute(MachineHosts, {
			kind: RivetComputer.name,
			// For Roam's own work on the computer, such as its Files panel.
			async connect(machine) {
				const closed = new AbortController(); // a last call for a deleted computer would make a new one
				const send = rivetHost.sendTo(machine);
				const computer = openComputer((op, body, signal) => send(op, body, signal ? AbortSignal.any([signal, closed.signal]) : closed.signal));
				const env = computerEnv(computer, { id: `rivet.computer:${machine}`, cwd: HOME });
				const fetch = () => Promise.reject(new Error("Web requests from a Rivet computer aren't supported yet"));
				return { host: { env, home: HOME as never, hidden: [], platform: "posix", uploads: UPLOADS, fetch }, close: () => closed.abort() };
			},
		});
	});
});
