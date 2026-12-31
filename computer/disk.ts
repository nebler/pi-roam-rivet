// Keeps the home folder in the actor's own SQLite database.
//
// agentOS works on files of the host. So at wake we write them out to a temporary folder, and after every change we save
// what is new. agentOS keeps two things in that folder:
//   blocks/        the content of bigger files. A block is named by its hash, so it never changes.
//   index.sqlite   everything else: names, dates, and the content of small files.
//
// The index is cut into pieces, also named by their hash. A save first adds the new blocks and pieces, which nothing uses
// yet, and then changes one row: the list of pieces. Whenever we are killed, the last complete save is what counts.
import { createHash } from "node:crypto";
import { linkSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { RawAccess } from "rivetkit/db";

const PIECE = 32 * 1024;
const BATCH = 4 * 1024 * 1024; // bytes per transaction

export const TABLES = [
	"CREATE TABLE IF NOT EXISTS pieces (key TEXT PRIMARY KEY, data BLOB)",
	"CREATE TABLE IF NOT EXISTS disk (id INTEGER PRIMARY KEY CHECK (id = 1), pieces TEXT)",
];

/** Writes the saved files out to `folder`. `flush` makes agentOS finish the writes it still holds back. */
export async function openDisk(db: RawAccess, folder: string, flush: () => Promise<void>) {
	const indexFile = join(folder, "index.sqlite");
	const blockFile = (key: string) => join(folder, "blocks", key.slice(0, 2), key.slice(2)); // where agentOS looks
	mkdirSync(join(folder, "blocks"), { recursive: true });
	const held = join(folder, "held"); // the blocks that a save still has to read

	const saved = new Set((await db.execute<{ key: string }>("SELECT key FROM pieces")).map((row) => row.key));
	const [row] = await db.execute<{ pieces: string }>("SELECT pieces FROM disk");
	let index: DatabaseSync | undefined; // our own view of agentOS's index

	if (row) {
		const parts: Buffer[] = [];
		for await (const [, data] of load(JSON.parse(row.pieces))) parts.push(data);
		writeFileSync(indexFile, Buffer.concat(parts));
		index = new DatabaseSync(indexFile);
		for await (const [key, data] of load(blocksIn(index))) {
			mkdirSync(dirname(blockFile(key)), { recursive: true });
			writeFileSync(blockFile(key), data);
		}
	}

	async function* load(keys: string[]): AsyncGenerator<[string, Buffer]> {
		for (let at = 0; at < keys.length; at += 32) yield* await Promise.all(keys.slice(at, at + 32).map(async (key): Promise<[string, Buffer]> => {
			// As hex, because Rivet gives a BLOB back as a list of numbers, which is much slower.
			const [found] = await db.execute<{ hex: string }>("SELECT hex(data) AS hex FROM pieces WHERE key = ?", key);
			if (!found) throw new Error("The computer's disk is damaged: a piece of it is missing");
			return [key, Buffer.from(found.hex, "hex")];
		}));
	}

	/** Everything changed before this call is kept once it returns. */
	async function trySave(alreadyHeld: Set<string>): Promise<void> {
		index ??= new DatabaseSync(indexFile);
		await flush();
		let blocks: string[], bytes: Uint8Array;
		index.exec("BEGIN"); // both reads see the same moment, while programs go on writing
		try {
			blocks = blocksIn(index);
			// If a program replaces a file, agentOS deletes its old blocks. Under a second name they stay until we have read them.
			for (const key of blocks) if (!saved.has(key) && !alreadyHeld.has(key)) {
				linkSync(blockFile(key), join(held, key));
				alreadyHeld.add(key);
			}
			bytes = index.serialize();
		} finally {
			index.exec("COMMIT");
		}

		const wanted = new Map<string, () => Uint8Array>();
		const pieces: string[] = [];
		for (let at = 0; at < bytes.length; at += PIECE) {
			const piece = bytes.subarray(at, at + PIECE);
			const key = `index-${createHash("sha256").update(piece).digest("hex")}`;
			pieces.push(key);
			wanted.set(key, () => piece);
		}
		for (const key of blocks) wanted.set(key, () => readFileSync(join(held, key)));

		const missing = [...wanted.keys()].filter((key) => !saved.has(key));
		const unused = [...saved].filter((key) => !wanted.has(key));
		do {
			const batch = new Map<string, Uint8Array>();
			for (let size = 0; size < BATCH && missing.length > 0; ) {
				const key = missing.pop()!;
				batch.set(key, wanted.get(key)!());
				size += batch.get(key)!.length;
			}
			await db.transaction(async (tx) => {
				for (const [key, data] of batch) await tx.execute("INSERT OR IGNORE INTO pieces VALUES (?, ?)", key, data);
				if (missing.length > 0) return;
				await tx.execute("INSERT OR REPLACE INTO disk VALUES (1, ?)", JSON.stringify(pieces));
				for (const key of unused) {
					saved.delete(key); // first, in case the transaction fails
					await tx.execute("DELETE FROM pieces WHERE key = ?", key);
				}
			});
			for (const key of batch.keys()) saved.add(key); // only now: a transaction that fails keeps none of them
		} while (missing.length > 0);
	}

	return {
		isNew: !row,
		/** A block may be deleted in the moment between our look at the index and its second name. Then we look again. What the
		 * tries before have held stays, so each has less to do and gets ahead of the program that writes. */
		async save(): Promise<void> {
			const alreadyHeld = new Set<string>();
			mkdirSync(held);
			try {
				for (let tries = 1; ; tries++) {
					try {
						return await trySave(alreadyHeld);
					} catch (error) {
						if ((error as NodeJS.ErrnoException).code !== "ENOENT" || tries === 50) throw error;
					}
				}
			} finally {
				rmSync(held, { recursive: true, force: true });
			}
		},
		close: () => index?.close(),
	};
}

/** The one place that reads a table agentOS doesn't document, so its version is pinned in package.json (README.md says why we
 * do it). Not from `agentos_fs_block_refs`, which also lists deleted blocks. */
function blocksIn(index: DatabaseSync): string[] {
	return index.prepare("SELECT DISTINCT block_key AS key FROM agentos_fs_chunks").all().map((row) => row.key as string);
}
