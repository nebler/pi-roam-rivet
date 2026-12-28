// The file calls of a computer. Nothing imports this file: files.ts sends it to agentOS, which runs it on the computer.
//
// In the home folder, agentOS gets many links wrong: it can say that it wrote through one while the file stays as it was.
// So every call first finds the real place itself, with `behind` or `at`.
const fs = require("node:fs");
const { basename, dirname, join } = require("node:path").posix;

const calls = {
	stat: ({ path, follow }) => entry(basename(path), fs.lstatSync(follow ? behind(path) : at(path))),

	/** Up to `count` of the names that come after the name `after`. */
	list({ path, after, count }) {
		const folder = behind(path);
		const names = fs.readdirSync(folder).filter((name) => name > after).sort().slice(0, count);
		const found = names.map((name) => [name, look(join(folder, name))]);
		return { names, entries: found.filter(([, stat]) => stat).map(([name, stat]) => entry(name, stat)) }; // the others were deleted meanwhile
	},

	realpath({ path }) {
		const real = behind(path);
		fs.lstatSync(real); // an error if nothing is there
		return real;
	},

	write: ({ path, data }) => put(path, data, false),

	append: ({ path, data }) => put(path, data, true),

	truncate: ({ path, size }) => fs.truncateSync(behind(path), size),

	mkdir({ path, recursive }) {
		if (recursive && look(behind(path))?.isDirectory()) return;
		if (look(at(path))) throw new Error(`EEXIST: already there: ${path}`); // for a file, agentOS says "permission denied"
		fs.mkdirSync(at(path), { recursive });
	},

	remove({ path, recursive, force }) {
		const place = at(path);
		if (!recursive && look(place)?.isDirectory()) fs.rmdirSync(place);
		else fs.rmSync(place, { recursive, force });
	},

	rename({ from, to }) {
		fs.lstatSync(at(from)); // an error if nothing is there
		if (at(from) !== at(to)) fs.renameSync(at(from), at(to)); // agentOS loses a file that gets its own name
	},

	/** Puts the file `from` in the place of `to`, with the rights that `to` had. */
	replace({ from, to }) {
		const old = look(behind(to));
		if (old) fs.chmodSync(at(from), old.mode & 0o7777);
		fs.renameSync(at(from), at(to));
	},

	chown: ({ path, user }) => fs.chownSync(path, user, user),
};

function put(path, data, append) {
	const file = behind(path);
	const bytes = Buffer.from(data, "base64");
	if (!look(dirname(file))) fs.mkdirSync(dirname(file), { recursive: true });
	const old = look(file);
	if (append && old) {
		try {
			fs.appendFileSync(file, bytes);
		} catch (error) {
			if (old.isFile()) fs.truncateSync(file, old.size); // a full disk may have taken a part
			throw error;
		}
	} else fs.writeFileSync(file, bytes); // without a flag: with one, agentOS empties the file first, and a full disk would lose it
}

/** The place of `path` itself, which may be a link. */
function at(path) {
	if (/\/(\.\.)?$/.test(path)) behind(path); // an error if what comes before isn't a folder
	return join(behind(`${dirname(path)}/`), basename(path));
}

/** The place that `path` leads to. Nothing has to be there yet. What is followed by a slash has to be a folder. */
function behind(path) {
	let done = "/";
	const rest = path.split("/");
	for (let links = 0; rest.length > 0; ) {
		const next = join(done, rest.shift());
		const there = look(next);
		if (!there?.isSymbolicLink()) {
			if (there && !there.isDirectory() && rest.length > 0) throw new Error(`ENOTDIR: not a folder: ${next}`);
			if (!there && rest.includes("..")) throw new Error(`ENOENT: no such folder: ${next}`);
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

/** What is at `path`, or nothing. */
function look(path) {
	return fs.lstatSync(path, { throwIfNoEntry: false });
}

function entry(name, stat) {
	const kind = stat.isSymbolicLink() ? "symlink" : stat.isDirectory() ? "directory" : "file";
	return { name, kind, size: stat.size, mtimeMs: stat.mtimeMs };
}
