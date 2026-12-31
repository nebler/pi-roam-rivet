# Linux computers (Docker)

agentOS runs JavaScript and WebAssembly. Native Linux programs, such as the compiler of [Blood](https://github.com/anomalyco/blood), do not start there. For those, a computer can run inside a Linux container instead.

## Setup

You need Docker. Build the image once (from a clone, or straight from GitHub if you installed via `pi-roam plugin install`):

```sh
docker build -t rivet-computer-linux computer                                             # in a local clone
# or without cloning:
docker build -t rivet-computer-linux https://github.com/nebler/pi-roam-rivet.git#main:computer
```

`computer/Dockerfile` is also shipped inside the installed plugin package (under the `sources` symlink shown by `pi-roam paths`).

Then restart Pi Roam with `COMPUTER_IMAGE` set:

```sh
COMPUTER_IMAGE=rivet-computer-linux pi-roam restart
```

It is still a Rivet actor. The actor starts the container when it wakes and stops it when it sleeps, through [Rivet's own Docker provider](https://rivet.dev/docs/actors/agents/sandbox-providers).

A computer gets its kind when it is first used, and keeps it: computers you already used stay agentOS. Both look the same in Pi Roam, so give a new Linux computer a clear name, such as "Linux". See [`computer/linux.ts`](../computer/linux.ts).

## What is different from agentOS

- **Docker keeps the files, not the actor.** The whole container is kept, not only `/home/agentos`. If somebody deletes the container, its files are gone.
- **A container is a weaker wall than agentOS, so use it only for code you trust.** At every wake, `computer/linux.ts` blocks IPv6, private networks (`10.0.0.0/8`, `100.64.0.0/10`, `169.254.0.0/16`, `172.16.0.0/12`, `192.168.0.0/16`), and the host machine's IPv4 addresses at that moment. The internet and DNS stay open. The rules are applied right after the container starts, so they are a precaution, not a guarantee.
- **Resource limits.** Commands run as a non-root user (`uid 1000`) who cannot become root (`no-new-privileges`), with at most 4 GiB of memory and 2000 PIDs. CPU and disk are not limited.
- **Background processes and helper interference.** A program started with `&` keeps running until the computer sleeps, even if the computer is taken away from the chat. After a crash of Rivet, it keeps running until the computer is used again. A program can also make itself unstoppable until sleep, because the Docker provider tracks running commands in `/tmp/.rivet-exec`, which programs inside the container can modify. A program can also disturb file calls, which all go through one helper shell in the container; a disturbed call can fail, arrive late, or give a wrong answer.
- **Output and file limits.** The Docker provider mixes stdout and stderr into one stream and buffers them in memory: a command with more than 512 MB of output fails (V8's maximum string length). A file call times out after 50 seconds. Named pipes work only in commands.
- **Deletion.** Deleting a computer requires Docker to be running; if deletion fails, Pi Roam retries. `docker ps -a` shows these containers as `rivet-sandbox-...`.
- **Testing scope.** Tested with Docker Desktop on an Apple silicon Mac only. Rivet's Docker provider is marked "for local development".

## Why these choices

**Why not agentOS with [a sandbox attached](https://rivet.dev/agentos/docs/sandboxes)?** By default an attached sandbox is deleted when agentOS stops, so its files would be lost on every sleep. The agent would also have to know which commands need `agentos-sandbox run-command` in front.

**Why not `sandboxEnv` from `@rivet-dev/sandbox-adapter`?** `sandboxEnv` is built for Pi's coding tools alone and returns `not_supported` for listing, appending, renaming, creating directories, or removing files. Pi Roam needs those operations for its Files panel and uploads.

**Why one persistent helper in the container?** Starting a new `docker exec` for every file call takes about 60 ms on Docker Desktop. Keeping one helper shell open for the duration of a wake handles all file calls much faster (`computer/linux.ts`).
