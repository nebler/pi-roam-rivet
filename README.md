# Rivet computer

A plugin for [Pi Roam](https://www.npmjs.com/package/@earendil-works/pi-roam). It gives the agent a small computer of its own, which is a Rivet actor, instead of your laptop.
The computer sleeps when nobody uses it. The next message wakes it, and its files are still there.

[![A skeleton in a space suit at a small computer, next to a planet with a bleeding ring](demo/film.png)](demo/film.mp4)

[The film](demo/film.mp4) (one minute, with sound) is an animation. [The recording](demo/demo.mp4) (36 seconds, no sound) shows the real run behind it, cut and partly sped up:

[![Pi Roam next to the picture that the agent's program drew](demo/demo.png)](demo/demo.mp4)

An agent installed [Blood](https://github.com/anomalyco/blood), a new language, on its own [Linux computer](#a-linux-computer) and wrote a program that drew a bleeding planet. The computer fell asleep. Then somebody said that a new version was out. That message woke the computer, and the agent installed the new version and ran the same program again. [What was said](demo/blood/real/chat-new-version.md).

It also works without Docker: [an agent tries ZeroLang](demo/zerolang.mp4), with [the files it made](demo/zerolang).

This is a rough version that shows the idea. Tested on an Apple silicon Mac with Pi Roam 1.11.0 and Node 26.15.1.

## Try it

You need Pi Roam 1.11 and Node 26.15.1 or newer. Rivet runs locally without an account. Pi Roam still needs a model.

```sh
npm ci --ignore-scripts                          # in this folder
npx pi-roam plugin install /path/to/this/folder  # where your Pi Roam is
```

Pi Roam must not run from this folder's own `node_modules`: it refuses a plugin that holds the running Roam.

Then, in Pi Roam:

1. Coding → Settings → New here → Machines → Rivet computer → **Make**.
2. In a new chat, choose *without a project* → *Choose a folder* → *Rivet computer*.
3. Ask for something. The line below the chat says whether the computer is awake.

The plugin starts Rivet itself when a computer is first needed. The first start downloads agentOS tools into `~/.cache/agentos`.

## A Linux computer

agentOS runs JavaScript and WebAssembly. Programs made for Linux, such as the compiler of [Blood](https://github.com/anomalyco/blood), don't start there. For those, a computer can be a Linux container instead. You need Docker:

```sh
docker build -t rivet-computer-linux computer           # once, in this folder
COMPUTER_IMAGE=rivet-computer-linux npx pi-roam start   # new computers are Linux ones now
```

It is still a Rivet actor. The actor starts the container when it wakes and stops it when it sleeps, through [Rivet's own Docker provider](https://rivet.dev/docs/actors/agents/sandbox-providers). A computer stays the kind it was made as. See `computer/linux.ts`.

What is different:

- **Docker keeps the files, not the actor.** If somebody deletes the container, they are gone. All of the container is kept, not only the home folder.
- **A container is a weaker wall than agentOS, so use it only for code you trust.** At every wake the actor blocks IPv6, private networks and the addresses this machine has at that moment. The internet and DNS stay open. The rules come a moment after the container starts, so they are a precaution, not a guarantee.
- Commands run as a normal user who can't become root, with at most 4 GiB of memory. The disk they use is not limited.
- The provider gives a program's output and errors as one stream, and holds all of it in memory until the program ends. A very large output can use up that memory.
- If Rivet crashes, the container goes on until the computer is used again. Then it starts anew, and old programs have ended.
- Removal needs Docker running. If waking fails, Roam can retry. `docker ps -a` shows it as `rivet-sandbox-…`.
- Tested with Docker Desktop on an Apple silicon Mac only. Rivet calls this provider "for local development".

**Why not agentOS with [a sandbox attached](https://rivet.dev/agentos/docs/sandboxes)?** That sandbox is deleted when agentOS stops, so its files would be gone after every sleep. And the agent would have to know that some commands need `agentos-sandbox run-command` in front.

## How it works

```
the agent's tools → env.ts → relay.ts → host-process.ts → Rivet → computer/actor.ts → agentOS or Linux
 in the chat's worker          in Roam's server            in computer/host.ts
```

Read it in this order:

| File | What it does |
| --- | --- |
| `computer/actor.ts` | The computer: one Rivet actor that answers file and command calls. |
| `computer/disk.ts` | Keeps the home folder in the actor's own SQLite database. Every change is saved before the call is answered. |
| `computer/machine.ts`, `files.ts`, `tools.ts` | Start agentOS; read and change its files; add git, curl and ripgrep. |
| `computer/linux.ts` | The same for a Linux computer. |
| `computer/host.ts` | The program that runs Rivet. |
| `host-process.ts` | Starts that program from Roam's server, and again if it stops. |
| `computer/client.ts` | What a computer can do, and how to ask it. |
| `relay.ts` | Carries a chat's calls to Roam's server, which checks that its agent may work on the computer. |
| `env.ts` | Pi's way of using a machine (`ExecutionEnv`), on a computer. |
| `server.ts`, `worker.ts`, `web.tsx` | What Pi Roam loads: on its server, in each chat, and on the page. |

**Why not Rivet's own agentOS actor?** It would be the better base, but it runs only on Linux, and Pi Roam mostly runs on laptops. This plugin runs the agentOS library inside an ordinary actor instead, and saves the files itself.

## How it behaves

This is about the usual agentOS computer. Measured on a busy M-series Mac, with a small home folder:

| | |
| --- | --- |
| First command on a new computer, with Rivet's start | 6.7 s |
| A command while it is awake | 0.06 s |
| A command while it sleeps, with waking up | 0.5 to 1.4 s |
| After `kill -9` of Rivet, until the files can be read | 13 to 30 s, mostly Rivet's wait before it gives up on the old process |

- **Only the home folder is kept** (`/home/agentos`). Other places, such as `/tmp`, are empty after sleep.
- **It sleeps after 30 seconds without work.** A running command keeps it awake. Programs started with `&` end with their command.
- **A crash can lose the command that was running.** The actor rejects duplicate command IDs for an hour. It saves files before reporting success.
- **Rivet's token stays in Roam's server.** Chats never see it. Roam checks every call, and taking a computer away from a chat stops what runs.
- **Everyone who may use a computer shares its files.**

## agentOS limits

- It needs 4 GiB of free disk space to start.
- Not working: programs made for Linux, terminals in the page, web servers and MCP servers on the computer, programs with native parts (Vite, esbuild), `npm init`, and `npx <tool>` for a tool installed in the folder (use `node node_modules/<tool>/…`).
- It uses a private part of agentOS (`_vfs()` in `computer/machine.ts`), so a new version may break it.

## Tests

They use a real Rivet and real computers. `page.test.ts` and the demo also need Google Chrome, and the video needs ffmpeg.

```sh
npm test               # the computer, Pi's own tests for machines, and who may use a computer
npm run test:page      # the real Pi Roam in a browser
COMPUTER_IMAGE=rivet-computer-linux npm run test:linux   # Linux computers; test:page can be run like this too
npm run demo:roam      # starts a Pi Roam for the demo; sign in to a model there and make a computer
COMPUTER_IMAGE=rivet-computer-linux node demo/try-blood.ts   # scripted Blood run, without a model
node demo/record.ts bald "Try out …" "…"   # records a chat; still.ts takes a sharp picture of one answer
COMPUTER_IMAGE=rivet-computer-linux node demo/rehearse.ts    # tries the recorder with a scripted model
npm run demo           # makes demo/demo.mp4 from the recording
```
