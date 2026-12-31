# Rivet computer

Give your [Pi Roam](https://www.npmjs.com/package/@earendil-works/pi-roam) coding agent a computer of its own instead of shell access to your laptop. Each computer is a Rivet Actor running agentOS (or a Docker Linux container): it sleeps when idle, wakes on the next message, and keeps its files.

![A skeleton in a space suit at a small computer on a moon](demo/moon.png)

A real run, 1.6 times as fast. The agent tries [ZeroLang](demo/zerolang) on its computer, the computer falls asleep, and the next message wakes it with its files still there ([whole recording](demo/zerolang.mp4), 50 s, no sound):

![Pi Roam next to the page the agent made: the computer is awake, falls asleep, wakes up, and the files are still there](demo/loop.webp)

## Try it

You need [Pi Roam](https://www.npmjs.com/package/@earendil-works/pi-roam) 1.11 or newer with a model signed in, Node 26.15.1 or newer with `npm`, and macOS or Linux (not Alpine: agentOS needs glibc). You don't need a Rivet account. While Pi Roam runs:

```sh
pi-roam plugin install git:github.com/nebler/pi-roam-rivet
```

Or open **Plugins → Add plugin** in Pi Roam and paste `git:github.com/nebler/pi-roam-rivet`.

This downloads about 400 MB, so it can take a few minutes. The first start of a computer downloads about 200 MB more into `~/.cache/agentos`: agentOS, `git`, `curl` and `ripgrep`.

<details>
<summary>Install from a clone, to change the code</summary>

```sh
git clone https://github.com/nebler/pi-roam-rivet.git
cd pi-roam-rivet
npm ci --ignore-scripts
pi-roam plugin install "$PWD"
```

Use a Pi Roam that is installed outside this folder. Pi Roam refuses a plugin folder that holds the running Pi Roam.

</details>

Then, in Pi Roam:

1. Coding → Settings → New here → Machines → Rivet computer → **Make**.
2. In a new chat, choose *without a project* → *Choose a folder* → *Rivet computer*, wait for `/home/agentos`, and select it. (*Scratch folder* gives each chat its own folder on the same computer.)
3. Ask for something. The line below the chat shows whether the computer is awake, starting, or asleep.

Need native Linux binaries such as compilers? See [docs/linux.md](docs/linux.md) to back new computers with Docker instead of agentOS. [This recording](demo/demo.mp4) (36 s, no sound) shows an agent trying the language Blood on one ([what was said](demo/blood/real/chat-new-version.md)).

## How it works

```
agent tools -> env.ts -> relay.ts -> host-process.ts -> Rivet -> computer/actor.ts -> agentOS or Linux
 (chat worker)            (Roam server)                  (computer/host.ts)
```

Read the code in this order:

| File | Role |
| --- | --- |
| `computer/actor.ts`, `wire.ts` | One Rivet Actor per computer, handling file calls and streamed command execution. |
| `computer/disk.ts` | Persists `/home/agentos` inside the actor's SQLite database before each call returns. |
| `computer/machine.ts`, `files.ts`, `guest.js`, `tools.ts` | Starts agentOS, runs file calls inside the VM via `guest.js`, and caches `git`, `curl`, and `ripgrep`. |
| `computer/linux.ts`, `Dockerfile` | Same interface backed by Rivet's Docker sandbox provider and a persistent helper shell. |
| `computer/host.ts`, `host-process.ts` | Runs the local Rivet engine in a child process and restarts it on crashes so Roam stays up. |
| `computer/client.ts` | Client protocol for file chunks, retries, and framed command output. |
| `relay.ts`, `env.ts` | Checks chat permissions on Roam's server and implements Pi's `ExecutionEnv`. |
| `contract.ts`, `server.ts`, `worker.ts`, `web.tsx` | Pi Roam plugin glue for the server, chat workers, and browser UI. |

**Why not Rivet's own `agentOS` actor?** It would be the better base, but it runs only on Linux, and Pi Roam mostly runs on laptops. This plugin embeds `@rivet-dev/agentos` inside an ordinary RivetKit actor and persists files itself.

**Why `guest.js` for file calls?** `computer/files.ts` runs small file operations inside agentOS via the public `vm.javascript.evaluate` API (and reads file bytes with `readFileRange`), resolving symbolic links explicitly so Pi's tools match POSIX behavior without using private agentOS APIs.

**How are the files kept?** While a computer is awake, agentOS keeps its home folder in a few files on your machine. After every change, `computer/disk.ts` copies what is new into the actor's own SQLite database, and the last write of a save is one row that makes it count. So a crash leaves the last complete save.

To know which files are new, it runs one read-only query on a table that agentOS doesn't document (`agentos_fs_chunks`). That is why the agentOS version is pinned in `package.json`. The documented way, a `chunked_sqlite` mount, needs no such query and also passed the tests. But the same work (making a small project, commits, unpacking packages) took 86 seconds instead of 29, and the gap grows with the number of files. It would be the better choice once it is faster.

## What survives sleep and crashes

This table describes the default agentOS computer. For Docker containers, see [docs/linux.md](docs/linux.md).

| Event | `/home/agentos` | `/tmp` | Running command |
| --- | --- | --- | --- |
| Idle sleep (30 s, or `COMPUTER_SLEEP_MS`) | Kept | Cleared | Keeps computer awake until done (`&` jobs stop with it) |
| Clean Pi Roam stop | Kept (30 s save window) | Cleared | Stopped; changes saved if finished within 30 s |
| Crash or `kill -9` of Rivet | Last completed call or 20 s save kept | Cleared | Lost and reported to chat; never run twice |
| Deleting the computer | Deleted with the actor | Deleted | Stopped |

- A command reports its exit code only after its files are saved. Long output is saved in `/home/agentos/.pi/output` (first 4 MB per command, last 20 outputs).
- Right after a crash, reads and commands wait up to 60 seconds for Rivet to recover. A file write may fail right away and can be retried.
- Rivet's auth token stays inside Roam's server. Roam checks permission on every call, and revoking a chat's access stops running commands. Everyone who may use a computer shares its files.

## Limits

- **Local only and disk requirements.** Runs a local Rivet engine only (no Rivet Cloud). Needs 4 GiB of free disk space to start, and each agentOS computer holds at most 1 GiB. Large home folders slow down waking.
- **agentOS runtime limits.** Runs JavaScript and WebAssembly, not native Linux binaries, terminals in the page, web servers, MCP servers, native Node addons (such as Vite or esbuild), `npm init`, or local `npx <tool>` (use `node node_modules/<tool>/...`).
- **agentOS symlink write bug.** Inside agentOS, a Node program calling `fs.writeFileSync` through a symbolic link silently changes nothing in `/home/agentos` with no error. Pi's own tools work around this in `computer/guest.js`.
- **Linux (Docker) computers are a weaker boundary.** Use them only for code you trust. Docker holds the files (not the actor), stdout and stderr are mixed with a 512 MB limit, and background jobs keep running until sleep.

Full details, timings, macOS and systemd notes, and demo scripts: [docs/agentos.md](docs/agentos.md) and [docs/linux.md](docs/linux.md).

## Tests

Tests run a real Rivet engine and real computers. `test:page` also needs Google Chrome.

```sh
npm run check                                          # TypeScript and Pi Roam plugin check
npm test                                               # computer, Pi ExecutionEnv conformance, and Roam permissions
npm run test:page                                      # real Pi Roam in Chrome
COMPUTER_IMAGE=rivet-computer-linux npm run test:linux # Docker Linux computers (test:page supports this too)
```

## How this was made

Coding agents wrote most of this code. I chose the idea, the goals and what counts as finished. It is an experiment, not a product.

Tested with Pi Roam 1.11.0 and Node 26.15.1 on an Apple silicon Mac, and in a Debian container on that Mac. Licensed under [Apache-2.0](LICENSE).
