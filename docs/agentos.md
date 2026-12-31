# agentOS details and limits

This page covers the operational limits, crash details, and recording scripts for the default agentOS computer. For Docker containers, see [linux.md](linux.md).

## Platform and setup

- **Linux requires glibc.** `@rivet-dev/agentos` 0.5.0-rc.7 ships native sidecar binaries for macOS (x64/arm64) and Linux (x64/arm64, glibc). Alpine Linux (musl) does not work.
- **First start download.** The first start downloads about 200 MB into `~/.cache/agentos`: the agentOS sidecar binary (~162 MB) and `git`, `curl`, and `ripgrep` packages (~35 MB).
- **Local Rivet only.** The plugin starts a local Rivet engine on `127.0.0.1` without an account. It does not connect to Rivet Cloud, and clears any `RIVET*` environment variables (except `RIVET_LOG_LEVEL`) so it does not interfere with your own Rivet setup.
- **Disk space.** Rivet's data lives in `rivet.computer` inside Pi Roam's data folder, along with a random auth token. Rivet's local engine needs 4 GiB of free disk space to start (`computer/host.ts` checks this before launching). Rivet storage can take up to about 2.5 times the size of the stored files.

## Files, size, and speed

Measured on an Apple silicon Mac with a small home folder (longer numbers are from a heavily loaded machine):

| Operation | Typical time |
| --- | --- |
| First command on a new computer (including Rivet start) | 3 to 8 s |
| Command while awake | ~0.06 s |
| Command while asleep (including wake) | 0.2 to 0.6 s |
| Writing a 6 MB file | 0.5 to 1 s |
| Recovery after `kill -9` of Rivet | 6 to 30 s (mostly Rivet timing out the old process) |

- **1 GB disk limit.** Each agentOS computer holds at most 1 GiB (`maxFilesystemBytes: 2 ** 30`) and 200,000 inodes. Large home folders slow down waking: in an earlier test with 600 MB, waking took 26 s. Writing that much in one command can overload Rivet; if saving fails, the chat is told that the files were not saved.
- **Only `/home/agentos` survives sleep.** Everything outside `/home/agentos`, including `/tmp`, is empty after sleep. Long command output is saved in `/home/agentos/.pi/output`: the first 4 MB per command, keeping the last 20 outputs.
- **Idle sleep.** A computer sleeps after 30 seconds without work, or after `COMPUTER_SLEEP_MS`. A running command keeps it awake. Background processes started with `&` end with their command.
- **Deleting a computer.** Deleting removes the actor in Rivet. Traces of its files can remain in Rivet's storage until Rivet compacts or cleans up.

## What does not work on agentOS

- Native Linux binaries (use a [Linux computer](linux.md) instead)
- Interactive terminals in the Pi Roam page
- Web servers and MCP servers running on the computer
- Node packages with native addons (such as Vite or esbuild)
- `npm init`, and `npx <tool>` for locally installed tools (run `node node_modules/<tool>/...` instead)
- File watching (`watch` returns `not_supported`)
- **agentOS symlink write bug.** Inside agentOS, a Node program that writes a whole file through a symbolic link (`fs.writeFileSync`) silently changes nothing in the home folder and returns no error. Pi's own file tools avoid this by resolving links first in `computer/guest.js`.

## Crashes, shutdown, and process hygiene

- **Running commands during a crash.** A crash can lose the command that was running. The chat is told, and `computer/actor.ts` records command IDs in SQLite so the retry in `host-process.ts` never runs the same command twice. Right after a crash, reads and commands wait up to 60 seconds for Rivet to come back. A file write may fail immediately and can be retried. A command reports its exit code only after its files are saved.
- **macOS engine cleanup.** On macOS, Rivet's engine process stays alive if `computer/host.ts` is killed with `SIGKILL`. On the next start, `computer/host.ts` finds the orphaned engine with `ps` and stops it.
- **Shutdown grace period and systemd.** When Pi Roam stops cleanly, a computer has 30 seconds to save changes from a running command (set by Rivet's shutdown budget; `sleepGracePeriod` is 60 s). If you run Pi Roam as a systemd service, it likely needs `KillMode=mixed`: by default systemd signals Rivet's engine at the same time as Pi Roam, which loses unsaved changes.
- **Access control.** Rivet's auth token stays inside Roam's server and is never exposed to chats. Roam checks permission on every call via `relay.ts`, and revoking a chat's access stops running commands. Everyone who has access to a given computer shares its files.

## Demo recording scripts

These scripts record a real Pi Roam browser session (requires Google Chrome, and `ffmpeg` for video rendering):

```sh
npm run demo:roam      # starts a kept Pi Roam instance; sign in to a model and make a computer
node demo/record.ts my-take "Try out ..." "..."   # records a chat (default model: GPT-6.3 Astra, or MODEL=<name>)
node demo/roam.ts remove   # deletes that Pi Roam and its sign-in (Linux containers remain in Docker)
COMPUTER_IMAGE=rivet-computer-linux node demo/rehearse.ts    # tests the recorder with a scripted model
COMPUTER_IMAGE=rivet-computer-linux node demo/try-blood.ts   # scripted Blood run without a model
```

`demo/still.ts` captures a clean screenshot of one message in a finished chat. `npm run demo` rebuilds `demo/demo.mp4` from `demo/takes/bald/take.json`, which is gitignored because raw recordings are over 1 GB.
