# Git Bisect

When to use: find which commit introduced a regression.

Steps:
1. Run `git bisect start`, mark a known good commit and a known bad commit.
2. Let the shared checker drive the search: `git bisect run python3 ../shared/check.py`.
3. Finish with `git bisect reset`.
