// The file calls of a computer. Nothing imports this file: files.ts sends it to agentOS, which runs it on the computer.
const fs = require("node:fs");
const { basename, dirname, join } = require("node:path").posix;

const calls = {
	stat: ({ path, follow }) => entry(path, follow ? fs.statSync(path) : fs.lstatSync(path)),

	list: ({ path }) => fs.readdirSync(path).sort().flatMap((name) => {
		const found = look(join(path, name));
		return found ? [entry(join(path, name), found)] : []; // else it was deleted meanwhile
	}),

	realpath: ({ path }) => realpath(path),

	write: ({ path, data }) => put(path, data, "w"),

	append: ({ path, data }) => put(path, data, "a"),

	truncate: ({ path, size }) => fs.truncateSync(realpath(path), size),

	mkdir({ path, recursive }) {
		const there = look(path) && fs.statSync(path);
		// If a file is there, the recursive one says "permission denied". The other one says that it's there.
		fs.mkdirSync(path, { recursive: recursive && (!there || there.isDirectory()) });
	},

	remove({ path, recursive, force }) {
		if (!recursive && look(path)?.isDirectory()) fs.rmdirSync(path);
		else fs.rmSync(path, { recursive, force });
	},

	rename: ({ from, to }) => fs.renameSync(from, to),

	/** Puts the file `from` in the place of `to`, with the rights that `to` had. */
	replace({ from, to }) {
		const old = look(to);
		if (old) fs.chmodSync(from, old.mode & 0o7777);
		fs.renameSync(from, to);
	},

	chown: ({ path, user }) => fs.chownSync(path, user, user),
};

function put(path, data, flag) {
	// On this kind of disk, agentOS says that it wrote through a link, but the file stays as it was. So we write to the file itself.
	const file = look(path)?.isSymbolicLink() ? realpath(path) : path;
	fs.mkdirSync(dirname(file), { recursive: true });
	fs.writeFileSync(file, Buffer.from(data, "base64"), { flag });
}

/** agentOS's own `realpath` doesn't follow relative links on this kind of disk. */
function realpath(path) {
	let done = "/";
	const rest = path.split("/");
	for (let links = 0; rest.length > 0; ) {
		const next = join(done, rest.shift());
		if (!fs.lstatSync(next).isSymbolicLink()) {
			done = next;
			continue;
		}
		if (++links > 40) throw new Error(`ELOOP: too many links: ${path}`);
		const target = fs.readlinkSync(next);
		if (target.startsWith("/")) done = "/";
		rest.unshift(...target.split("/"));
	}
	return done;
}

/** What is at `path`, a link itself too, or nothing. */
function look(path) {
	return fs.lstatSync(path, { throwIfNoEntry: false });
}

function entry(path, found) {
	const kind = found.isSymbolicLink() ? "symlink" : found.isDirectory() ? "directory" : "file";
	return { name: basename(path), path, kind, size: found.size, mtimeMs: found.mtimeMs };
}
