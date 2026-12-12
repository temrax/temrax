# Windows package tests and the keeper installer

The release script calls the keeper installer. A comment in the installer names that
caller. Following the comment backwards also reaches the release workflow checker,
where the end of `/\bsecrets\./` looks like a reference to the current directory.
Together these edges made unrelated script changes run the Windows package matrix.

When only the installer requests the matrix, the selector walks from it to its inputs.
Both Node lines strip types in memory. The selector skips line and block comments
while preserving quoted strings. From the first template or possible regular expression
onwards it keeps potential comments as evidence because their boundaries are uncertain.
It ignores the specific pattern form
`/\bword\./` and keeps real directory references such as `'./'`. An input it cannot
read or classify keeps the matrix. The planner needs no dependency installation.

Package changes and full runs keep their own Windows coverage. The original text search
still selects Linux tests and `windows-proof`, including readers found through comments.
