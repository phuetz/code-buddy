# Git Bisect

When to use: find which commit introduced a regression.

Steps:
1. Run `git bisect start`.
2. Mark a known good commit with `git bisect good <sha>` and a known bad commit with `git bisect bad <sha>`.
3. Run the project's own test command at each step (`npm test -- tests/path/to/file.test.ts`), then `git bisect reset`.
