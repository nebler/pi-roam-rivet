// The computer inside a chat: where the agent's file and command tools go.
import { contribute, type Ctx, defineFacet, type PiRoamPrincipal, untilAborted } from "@earendil-works/pi-roam/v1";
import { MachineEnvs } from "@earendil-works/pi-roam/v1/worker/environments";
import { thingHarness } from "@earendil-works/pi-roam/v1/worker/harness";
import { ComputerError, openComputer } from "./computer/client.ts";
import { Relay, RivetComputer } from "./contract.ts";
import { computerEnv, UPLOADS } from "./env.ts";
import { rivetComputerPlugin } from "./plugin.ts";
import { useRelay } from "./relay.ts";

async function notSupported(): Promise<never> {
	throw new ComputerError("not_supported", "MCP servers can't run on a Rivet computer yet");
}

export default defineFacet((host, self) => {
	thingHarness(self, RivetComputer);
	contribute(host, rivetComputerPlugin.id("envs"), (part) => {
		const live = Promise.withResolvers<Ctx<PiRoamPrincipal>>();
		part.onLive(async (ctx) => {
			live.resolve(ctx);
			await untilAborted(ctx);
		});
		part.contribute(MachineEnvs, [{
			kind: RivetComputer.name,
			async env(machine, workspace, { folder }) {
				const ctx = await live.promise;
				const relay = await ctx.get(Relay, { workspace, machine });
				return computerEnv(openComputer(useRelay(relay, ctx)), { id: `rivet.computer:${machine}`, cwd: folder });
			},
			process: notSupported,
			fetch: notSupported,
			uploads: async () => UPLOADS,
		}]);
	});
});
