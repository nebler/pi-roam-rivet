# Rivet computer

A plugin for [Pi Roam](https://www.npmjs.com/package/@earendil-works/pi-roam). The agent works on a small computer of its own instead of on your laptop. That computer is a Rivet actor:
it sleeps when nobody uses it, the next message wakes it, and its files are still there.

[![A skeleton in a space suit at a small computer, next to a planet with a bleeding ring](demo/film.png)](demo/film.mp4)

[The film](demo/film.mp4) (one minute, with sound) is an animation. [The recording](demo/demo.mp4) (36 seconds, no sound) shows the real run behind it, cut and partly sped up:

[![Pi Roam next to the picture that the agent's program drew](demo/demo.png)](demo/demo.mp4)

An agent installed [Blood](https://github.com/anomalyco/blood), a new language, on its own [Linux computer](#a-linux-computer) and wrote a program that drew a bleeding planet. The computer fell asleep. Then somebody said that a new version was out. That message woke the computer, and the agent installed the new version and ran the same program again. [What was said](demo/blood/real/chat-new-version.md).

It also works without Docker: [an agent tries ZeroLang](demo/zerolang.mp4), with [the files it made](demo/zerolang).

This is a rough version that shows the idea. Tested with Pi Roam 1.11.0 and Node 26.15.1 on an Apple silicon Mac, and in a Debian container on that Mac.

## Try it

You need Pi Roam 1.11 and Node 26.15.1 or newer. The plugin runs Rivet on your machine, without an account; it can't use Rivet Cloud. Pi Roam still needs a model. On Linux, agentOS needs glibc, so Alpine doesn't work.

```sh
npm ci --ignore-scripts                          # in this folder
npx pi-roam plugin install /path/to/this/folder  # where your Pi Roam is, while it runs
```

Pi Roam must not run from this folder's own `node_modules`: it refuses a plugin that holds the running Roam.

Then, in Pi Roam:

1. Coding → Settings → New here → Machines → Rivet computer → **Make**.
2. In a new chat, choose *without a project* → *Choose a folder* → *Rivet computer*, wait until it shows `/home/agentos`, and choose that. (*Scratch folder* gives every chat a folder of its own on the same computer.)
3. Ask for something. The line below the chat says whether the computer is awake.

The plugin starts Rivet itself when a computer is first needed. The first start downloads about 200 MB into `~/.cache/agentos`: agentOS and its tools.

## A Linux computer

agentOS runs JavaScript and WebAssembly. Programs made for Linux, such as the compiler of [Blood](https://github.com/anomalyco/blood), don't start there. For those, a computer can be a Linux container instead. You need Docker:

```sh
docker build -t rivet-computer-linux computer             # once, in this folder
COMPUTER_IMAGE=rivet-computer-linux npx pi-roam restart   # where your Pi Roam is
```

It is still a Rivet actor. The actor starts the container when it wakes and stops it when it sleeps, through [Rivet's own Docker provider](https://rivet.dev/docs/actors/agents/sandbox-providers). A computer gets its kind when it is first used, and keeps it: the ones you have used stay agentOS. Both look the same in Pi Roam, so give a new one a name that tells, such as "Linux". See `computer/linux.ts`.

What is different:

- **Docker keeps the files, not the actor**: the whole container, not only the home folder. If somebody deletes the container, they are gone.
- **A container is a weaker wall than agentOS, so use it only for code you trust.** At every wake the actor blocks IPv6, private networks and the addresses this machine has at that moment. The internet and DNS stay open. The rules come a moment after the container starts, so they are a precaution, not a guarantee.
- Commands run as a normal user who can't become root, with at most 4 GiB of memory. CPU and disk are not limited.
- A program started with `&` goes on until the computer sleeps, even if the computer is taken away from the chat. After a crash of Rivet it goes on until the computer is used again. A program can also make itself unstoppable until then: the provider notes what runs in a place that programs can change. And it can disturb file calls, which all go through one helper in the container; then a call fails, comes late or gives a wrong answer.
- The provider mixes a program's output and errors, and holds them in memory: a command with more than 512 MB fails. A file call ends after 50 seconds. Named pipes work only in commands.
- Deleting a computer needs Docker running; if it fails, Roam tries again. `docker ps -a` shows the containers as `rivet-sandbox-…`.
- Tested with Docker Desktop on an Apple silicon Mac only. Rivet calls this provider "for local development".

**Why not agentOS with [a sandbox attached](https://rivet.dev/agentos/docs/sandboxes)?** By default that sandbox is deleted when agentOS stops, so its files would be gone after every sleep. And the agent would have to know that some commands need `agentos-sandbox run-command` in front.

**Why not `sandboxEnv` from the package with the Docker provider?** It is made for Pi's own tools, and can't list, append to, rename or remove files. Pi Roam needs that to show folders and take uploads.

## How it works

```
the agent's tools → env.ts → relay.ts → host-process.ts → Rivet → computer/actor.ts → agentOS or Linux
 in the chat's worker          in Roam's server            in computer/host.ts
```

Read it in this order:

| File | What it does |
| --- | --- |
| `computer/actor.ts`, `wire.ts` | The computer: one Rivet actor that answers file and command calls, and what such a call looks like. |
| `computer/disk.ts` | Keeps the home folder in the actor's own SQLite database. Every change is saved before the call is answered. |
| `computer/machine.ts`, `files.ts`, `guest.js`, `tools.ts` | Start agentOS; read and change its files, with a small program that runs on the computer itself; add git, curl and ripgrep. |
| `computer/linux.ts` | The same for a Linux computer. |
| `computer/host.ts` | The program that runs Rivet. |
| `host-process.ts` | Starts that program from Roam's server, and again if it stops. If Rivet crashes, Roam goes on. |
| `computer/client.ts` | What a computer can do, and how to ask it. |
| `relay.ts` | Carries a chat's calls to Roam's server, which checks that its agent may work on the computer. |
| `env.ts` | Pi's way of using a machine (`ExecutionEnv`), on a computer. |
| `contract.ts`, `server.ts`, `worker.ts`, `web.tsx` | What Pi Roam loads: on its server, in each chat, and on the page. `contract.ts` is what these share. |

**Why not Rivet's own agentOS actor?** It would be the better base, but it runs only on Linux, and Pi Roam mostly runs on laptops. This plugin runs the agentOS library inside an ordinary actor instead, and saves the files itself.

## How it behaves

This is about the usual agentOS computer. Measured on an M-series Mac with a small home folder; the longer times are from when the Mac was very busy:

| | |
| --- | --- |
| First command on a new computer, with Rivet's start | 3 to 8 s |
| A command while it is awake | 0.06 s |
| A command while it sleeps, with waking up | 0.2 to 0.6 s |
| Writing a file of 6 MB | 0.2 to 0.5 s |
| After `kill -9` of Rivet, until it works again | 6 to 30 s, mostly Rivet's wait before it gives up on the old process |

- **Only the home folder is kept** (`/home/agentos`). Other places, such as `/tmp`, are empty after sleep. Long output is kept there too, in `~/.pi/output`: the first 4 MB of each, for the last 20 commands that had it.
- **It sleeps after 30 seconds without work**, or after `COMPUTER_SLEEP_MS`. A running command keeps it awake. Programs started with `&` end with their command.
- **A crash can lose the command that was running.** The chat is told, and the command is not run a second time. Right after a crash, reads and commands wait up to a minute for Rivet. A change to a file may fail at once; then it can be tried again. A command's success is told only when its files are saved.
- **On macOS, Rivet's engine goes on if its host is killed.** `computer/host.ts` finds it with `ps` at the next start, and ends it.
- **When Pi Roam stops, a computer has 30 seconds to save** what a running command changed. Rivet sets this limit. As a systemd service, Pi Roam probably needs `KillMode=mixed`: by default systemd stops Rivet's engine at the same moment, and those changes are lost.
- **Rivet's token stays in Roam's server.** Chats never see it. Roam checks every call, and taking a computer away from a chat stops what runs.
- **Everyone who may use a computer shares its files.**
- **Rivet's data is in one folder**, `rivet.computer` in Pi Roam's data folder, with the computers' files and the token. Rivet needs 4 GiB of free disk space to start, and can take 2.5 times the size of the files.
- **Deleting a computer deletes its actor.** Traces of its files can stay in Rivet's storage for a while, until Rivet cleans up.

## agentOS limits

- A computer holds at most 1 GB. Many files make it slower: with 600 MB, waking took 26 s. Writing that much in one command can overload Rivet; then the chat is told that the files were not saved.
- Not working: programs made for Linux, terminals in the page, web servers and MCP servers on the computer, programs with native parts (Vite, esbuild), `npm init`, and `npx <tool>` for a tool installed in the folder (use `node node_modules/<tool>/…`).
- A Node program that writes a whole file through a symbolic link (`fs.writeFileSync`) changes nothing in the home folder and gets no error. This is a bug of agentOS. Pi's own tools write to the file behind the link.
- It depends on one private part of agentOS, so a new version may break it: `computer/disk.ts` reads its table `agentos_fs_chunks` and knows where it puts its block files. agentOS's public way to keep files in one database, `chunked_sqlite`, gets slower with every file.

## Tests

They use a real Rivet and real computers. `page.test.ts` and the demo also need Google Chrome, and the video needs ffmpeg.

```sh
npm test               # the computer, Pi's own tests for machines, and who may use a computer
npm run test:page      # the real Pi Roam in a browser
COMPUTER_IMAGE=rivet-computer-linux npm run test:linux   # Linux computers; test:page can be run like this too
```

The demo:

```sh
npm run demo:roam      # starts a Pi Roam for the demo; sign in to a model there and make a computer
node demo/record.ts my-take "Try out …" "…"   # records a chat there with GPT-6.3 Astra, or MODEL=<name>; still.ts takes a sharp picture of one answer
node demo/roam.ts remove   # deletes that Pi Roam, with its sign-in; containers of Linux computers stay in Docker
COMPUTER_IMAGE=rivet-computer-linux node demo/rehearse.ts    # tries the recorder with a scripted model
COMPUTER_IMAGE=rivet-computer-linux node demo/try-blood.ts   # scripted Blood run, without a model
```
