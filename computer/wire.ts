// How a call to a computer travels: a POST whose body is the arguments as JSON, a newline, then raw bytes.
// A command's output comes back as frames: 1 byte for the kind, 4 bytes for the length, then the data.

export const ALIVE = 0; // the program starts, or it still runs: keeps a quiet line open
export const OUT = 1;
export const ERR = 2;
export const EXIT = 3; // the last frame: the exit code as text
export const FAILED = 4; // or this one: why there is no exit code

/** The code of an answer that means: nothing was done, ask again. */
export const FALLING_ASLEEP = "falling_asleep";

export const READS = ["stat", "list", "realpath", "read"]; // calls that change nothing

export function pack(args: unknown, data: Uint8Array = new Uint8Array()): Uint8Array {
	return Buffer.concat([Buffer.from(`${JSON.stringify(args)}\n`), data]);
}

export function unpack(body: Uint8Array): { args: any; data: Uint8Array } {
	const newline = body.indexOf(10);
	return { args: JSON.parse(Buffer.from(body.subarray(0, newline)).toString()), data: body.subarray(newline + 1) };
}

export function frame(kind: number, data: Uint8Array = new Uint8Array()): Uint8Array {
	const head = Buffer.alloc(5);
	head[0] = kind;
	head.writeUInt32BE(data.length, 1);
	return Buffer.concat([head, data]);
}

/** Finds the frames in a stream, however it was cut up on the way. */
export async function* frames(stream: AsyncIterable<Uint8Array>): AsyncGenerator<{ kind: number; data: Uint8Array }> {
	let rest = Buffer.alloc(0);
	for await (const piece of stream) {
		rest = Buffer.concat([rest, piece]);
		while (rest.length >= 5 && rest.length >= 5 + rest.readUInt32BE(1)) {
			const end = 5 + rest.readUInt32BE(1);
			yield { kind: rest[0]!, data: rest.subarray(5, end) };
			rest = rest.subarray(end);
		}
	}
}
