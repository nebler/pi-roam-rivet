# Rivet computer

A plugin for [Pi Roam](https://www.npmjs.com/package/@earendil-works/pi-roam). It gives the agent a small computer of its own, which is a Rivet actor, instead of your laptop.
The computer sleeps when nobody uses it. The next message wakes it, and its files are still there.

[![An agent tries ZeroLang on its own computer](demo/demo.png)](demo/demo.mp4)

[Watch the demo](demo/demo.mp4) (50 seconds). An agent tries [ZeroLang](https://github.com/vercel-labs/zerolang), Vercel's experimental language, on its own computer. The normal install doesn't work there, so it runs ZeroLang from its source instead, and writes a little game with it.

The video is a recording of the real Pi Roam with GPT-6.3 Astra. Nobody told the agent how to do it. The first message took 4 minutes and the second one 1 minute. The video is cut and sped up in places, and the captions, the orange label and the mouse are drawn on top. What the agent made is in [`demo/made`](demo/made).

This is a rough version that shows the idea. Tested on an Apple silicon Mac with Pi Roam 1.11.0 and Node 26.15.1.

## Try it

You need Pi Roam 1.11 and Node 26.15.1 or newer. Everything runs on your own machine, and Rivet needs no account.

```sh
npm ci --ignore-scripts                          # in this folder
npx pi-roam plugin install /path/to/this/folder  # where your Pi Roam is
```

Pi Roam must not run from this folder's own `node_modules`: it refuses a plugin that holds the running Roam.

Then, in Pi Roam:

1. Coding → Settings → New here → Machines → Rivet computer → **Make**.
2. In a new chat, choose *without a project* → *Choose a folder* → *Rivet computer*.
3. Ask for something. The line below the chat says whether the computer is awake.

The plugin starts Rivet itself when a computer is first needed. The first start downloads about 200 MB into `~/.cache/agentos`.

## A Linux computer

agentOS runs JavaScript and WebAssembly. Programs made for Linux, such as the compiler of [Blood](https://github.com/anomalyco/blood), don't start there. For those, a computer can be a Linux container instead. You need Docker:

```sh
docker build -t rivet-computer-linux computer           # once, in this folder: 940 MB
COMPUTER_IMAGE=rivet-computer-linux npx pi-roam start   # new computers are Linux ones now
```

It is still a Rivet actor. The actor starts the container when it wakes and stops it when it sleeps, through [Rivet's own Docker provider](https://rivet.dev/docs/actors/agents/sandbox-providers). A computer stays the kind it was made as. Everything is in `computer/linux.ts`.

What is different:

- **Docker keeps the files, not the actor.** If somebody deletes the container, they are gone. All of the container is kept, not only the home folder.
- **It can use the internet, but not the machine it runs on** (tested). Docker alone would let it reach that machine, even its localhost. So at every wake, before anything runs, the actor closes this machine and all private networks to the container.
- **A container is a weaker wall than agentOS.** Programs run as a normal user who can't become root, with at most 4 GB of memory. The disk they use is not limited.
- Programs started with `&` run until the computer sleeps.
- The provider gives a program's output and errors as one stream, and holds all of it in memory until the program ends.
- If Rivet crashes, the container goes on until the computer is used again. Then it starts anew, and old programs have ended.
- If Docker doesn't run while you remove a computer, its container is left behind. `docker ps -a` shows it as `rivet-sandbox-…`.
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

Measured on a busy M-series Mac, with a small home folder:

| | |
| --- | --- |
| First command on a new computer, with Rivet's start | 6.7 s |
| A command while it is awake | 0.06 s |
| A command while it sleeps, with waking up | 0.5 to 1.4 s, or 3 to 4 s with ZeroLang's source in the home folder |
| After `kill -9` of Rivet, until the files can be read | 13 to 30 s, mostly Rivet's wait before it gives up on the old process |

- **Only the home folder is kept** (`/home/agentos`). Other places, such as `/tmp`, are empty after sleep.
- **It sleeps after 30 seconds without work.** A running command keeps it awake. Programs started with `&` end with their command.
- **A crash can lose the command that was running.** It is never run twice. Finished work is kept.
- **It can use the internet, but not the machine it runs on:** not its files, environment, localhost or network address (tested).
- **Rivet's token stays in Roam's server.** Chats never see it. Roam checks every call, and taking a computer away from a chat stops what runs.
- **Everyone who may use a computer shares its files.**

## Limits

- It needs 4 GB of free disk space to start.
- Not working: programs made for Linux, terminals in the page, web servers and MCP servers on the computer, programs with native parts (Vite, esbuild), `npm init`, and `npx <tool>` for a tool installed in the folder (use `node node_modules/<tool>/…`).
- Slow with very many small files: 6,000 took 23 seconds.
- Not tested: Linux and Rivet's cloud. Tried with one real model, GPT-6.3 Astra.
- Needs about 650 MB of packages.
- It uses a private part of agentOS (`_vfs()` in `computer/machine.ts`), so a new version may break it.

## Tests

They use a real Rivet and real computers. `page.test.ts` and the demo also need Google Chrome, and the video needs ffmpeg.

```sh
npm test               # the computer, Pi's own tests for machines, and who may use a computer
npm run test:page      # the real Pi Roam in a browser
COMPUTER_IMAGE=rivet-computer-linux npm run test:linux   # Linux computers; test:page can be run like this too
npm run demo:roam      # starts a Pi Roam for the demo; sign in to a model there and make a computer
COMPUTER_IMAGE=rivet-computer-linux node demo/try-blood.ts   # what an agent would do with Blood, without a model
node demo/record.ts first "Try out …"   # records a chat; then look.ts for the close-ups
COMPUTER_IMAGE=rivet-computer-linux node demo/rehearse.ts    # tries the recorder with a scripted model
npm run demo           # makes demo/demo.mp4 from the recordings
```
