# dotgit-parser

Read Git repository metadata directly from its `.git` directory without invoking Git or using dependencies.

## Usage

```js
const parseGit = require('dotgit-parser');

const repository = await parseGit('/path/to/project');
console.log(repository.origin?.fetch);
console.log(repository.head.hash);
```

The input may be a working tree, a `.git` directory, a bare repository, or a worktree whose `.git` is a file. For synchronous code, use `parseGit.parseGitSync(path)`.

The returned object includes:

- `origin` and `remotes`: configured remote URLs and refspecs
- `head`: symbolic ref, branch, detached state, and resolved commit hash
- `refs`, `branches`, and `tags`: loose and packed refs
- `reflogs`: parsed reflog entries with timestamps and messages
- `index`: index version, file entries, stages, and checksum
- `objects`: loose-object and pack-file counts and sizes
- `state`: merge, cherry-pick, revert, bisect, auto-merge, and shallow markers
- `stats`: convenient counts for refs, branches, tags, reflogs, and index entries

Missing optional Git files are represented by `null`, empty objects, or empty arrays where appropriate.