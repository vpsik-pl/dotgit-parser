const fs = require('node:fs');
const path = require('node:path');

function readText(filePath) {
	try {
		return fs.readFileSync(filePath, 'utf8');
	} catch (error) {
		if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return null;
		throw error;
	}
}

function resolveGitDir(inputPath) {
	const absolutePath = path.resolve(inputPath || process.cwd());
	const stat = fs.statSync(absolutePath);
	const gitPath = stat.isDirectory() && (fs.existsSync(path.join(absolutePath, '.git')) || !fs.existsSync(path.join(absolutePath, 'HEAD')))
		? path.join(absolutePath, '.git') : absolutePath;
	if (!fs.existsSync(gitPath)) throw new Error(`Git metadata was not found at ${gitPath}`);
	if (fs.statSync(gitPath).isFile()) {
		const match = /^gitdir:\s*(.+)\s*$/im.exec(fs.readFileSync(gitPath, 'utf8'));
		if (!match) throw new Error(`Invalid gitdir file: ${gitPath}`);
		return { gitDir: path.resolve(path.dirname(gitPath), match[1]), workTree: stat.isDirectory() ? absolutePath : null };
	}
	return { gitDir: path.resolve(gitPath), workTree: gitPath === absolutePath ? null : absolutePath };
}

function parseConfig(text) {
	const config = {};
	let section = '';
	for (const line of (text || '').split(/\r?\n/)) {
		const sectionMatch = /^\s*\[([^\]]+)\]\s*$/.exec(line);
		if (sectionMatch) {
			section = sectionMatch[1].trim();
			config[section] = config[section] || {};
			continue;
		}
		const valueMatch = /^\s*([^=\s]+)\s*=\s*(.*?)\s*$/.exec(line);
		if (valueMatch && section) config[section][valueMatch[1]] = valueMatch[2];
	}
	return config;
}

function parseRefs(gitDir, commonDir) {
	const refs = {};
	const readTree = (directory, prefix) => {
		if (!fs.existsSync(directory)) return;
		for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
			const entryPath = path.join(directory, entry.name);
			const name = `${prefix}${entry.name}`;
			if (entry.isDirectory()) readTree(entryPath, `${name}/`);
			else {
				const value = readText(entryPath);
				if (value) refs[name] = value.trim();
			}
		}
	};
	readTree(path.join(commonDir, 'refs'), 'refs/');
	const packed = readText(path.join(commonDir, 'packed-refs'));
	for (const line of (packed || '').split(/\r?\n/)) {
		const match = /^([0-9a-f]{40}|[0-9a-f]{64})\s+(refs\/\S+)$/.exec(line);
		if (match && !refs[match[2]]) refs[match[2]] = match[1];
	}
	return refs;
}

function parseReflog(text) {
	return (text || '').split(/\r?\n/).filter(Boolean).map((line) => {
		const match = /^(\S+) (\S+) (.+) (\d+) ([+-]\d{4})\t(.*)$/.exec(line);
		if (!match) return { raw: line };
		return { oldHash: match[1], newHash: match[2], actor: match[3], timestamp: Number(match[4]), timezone: match[5], message: match[6], date: new Date(Number(match[4]) * 1000).toISOString() };
	});
}

function parseIndex(buffer) {
	if (!buffer || buffer.length < 12 || buffer.toString('ascii', 0, 4) !== 'DIRC') return null;
	const version = buffer.readUInt32BE(4);
	const entryCount = buffer.readUInt32BE(8);
	let offset = 12;
	const entries = [];
	for (let index = 0; index < entryCount && offset + 62 <= buffer.length; index += 1) {
		const hash = buffer.toString('hex', offset + 40, offset + 60);
		const flags = buffer.readUInt16BE(offset + 60);
		const nameLength = flags & 0x0fff;
		const nameStart = offset + 62;
		const terminator = nameLength < 0x0fff ? nameStart + nameLength : buffer.indexOf(0, nameStart);
		if (terminator < 0 || terminator >= buffer.length) break;
		entries.push({ path: buffer.toString('utf8', nameStart, terminator), hash, stage: (flags >> 12) & 3 });
		offset = (terminator + 8) & ~7;
	}
	return { version, entryCount, entries, checksum: buffer.subarray(-20).toString('hex') };
}

function collectObjects(commonDir) {
	const objectsDir = path.join(commonDir, 'objects');
	let loose = 0;
	let looseBytes = 0;
	if (fs.existsSync(objectsDir)) {
		for (const entry of fs.readdirSync(objectsDir, { withFileTypes: true })) {
			if (!/^[0-9a-f]{2}$/.test(entry.name) || !entry.isDirectory()) continue;
			for (const object of fs.readdirSync(path.join(objectsDir, entry.name))) {
				if (!/^[0-9a-f]{38,62}$/.test(object)) continue;
				const objectPath = path.join(objectsDir, entry.name, object);
				loose += 1;
				looseBytes += fs.statSync(objectPath).size;
			}
		}
	}
	const packDir = path.join(objectsDir, 'pack');
	const packs = fs.existsSync(packDir) ? fs.readdirSync(packDir).filter((name) => name.endsWith('.pack')).map((name) => ({
		name, size: fs.statSync(path.join(packDir, name)).size, index: fs.existsSync(path.join(packDir, name.replace(/\.pack$/, '.idx')))
	})) : [];
	return { loose, looseBytes, packs, packCount: packs.length, total: loose + packs.length };
}

function parseGitSync(inputPath = process.cwd()) {
	const { gitDir, workTree } = resolveGitDir(inputPath);
	const commonDirText = readText(path.join(gitDir, 'commondir'));
	const commonDir = commonDirText ? path.resolve(gitDir, commonDirText.trim()) : gitDir;
	const config = parseConfig(readText(path.join(commonDir, 'config')));
	const headRaw = (readText(path.join(gitDir, 'HEAD')) || '').trim();
	const refs = parseRefs(gitDir, commonDir);
	const headRef = headRaw.startsWith('ref: ') ? headRaw.slice(5).trim() : null;
	const headHash = headRef ? refs[headRef] || null : (/^[0-9a-f]{40,64}$/.test(headRaw) ? headRaw : null);
	const remotes = {};
	for (const [section, values] of Object.entries(config)) {
		const match = /^remote "(.+)"$/.exec(section);
		if (match) remotes[match[1]] = { name: match[1], fetch: values.url || null, push: values.pushurl || values.url || null, refspec: values.fetch || null };
	}
	const reflogs = {};
	for (const ref of Object.keys(refs)) reflogs[ref] = parseReflog(readText(path.join(gitDir, 'logs', ref)));
	const indexPath = path.join(gitDir, 'index');
	const indexBuffer = readText(indexPath) === null ? null : fs.readFileSync(indexPath);
	const index = parseIndex(indexBuffer);
	const state = {};
	for (const file of ['MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'BISECT_HEAD', 'AUTO_MERGE', 'shallow']) {
		const value = readText(path.join(gitDir, file));
		if (value !== null) state[file.toLowerCase()] = value.trim().split(/\r?\n/).filter(Boolean);
	}
	const branches = Object.fromEntries(Object.entries(refs).filter(([name]) => name.startsWith('refs/heads/')).map(([name, hash]) => [name.slice(11), hash]));
	const tags = Object.fromEntries(Object.entries(refs).filter(([name]) => name.startsWith('refs/tags/')).map(([name, hash]) => [name.slice(10), hash]));
	return {
		gitDir, commonDir, workTree, bare: !workTree,
		head: { raw: headRaw || null, ref: headRef, branch: headRef && headRef.startsWith('refs/heads/') ? headRef.slice(11) : null, detached: !headRef, hash: headHash },
		origin: remotes.origin || null, remotes, config, refs, branches, tags, reflogs, index,
		objects: collectObjects(commonDir), state,
		stats: { refs: Object.keys(refs).length, branches: Object.keys(branches).length, tags: Object.keys(tags).length, reflogEntries: Object.values(reflogs).flat().length, indexEntries: index ? index.entryCount : 0 }
	};
}

async function parseGit(inputPath = process.cwd()) {
	return parseGitSync(inputPath);
}

module.exports = parseGit;
module.exports.parseGit = parseGit;
module.exports.parseGitSync = parseGitSync;
