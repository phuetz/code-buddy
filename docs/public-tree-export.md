# Preparing a public root tree

The working repository can retain private coordination and QA material. Do not publish its existing history. The export command produces a new directory from a selected committed tree and never creates a repository, root commit, tag or release.

1. Review and commit the intended source changes locally.
2. Review [the exclusion policy](../scripts/public-tree-exclusions.json). It omits internal reports and archived working notes, QA and scratch data, agent-specific configuration, runtime state, obsolete private media and build artefacts. Original working files are preserved. A small explicit `include` list retains the contributor guides `AGENTS.md` and `CLAUDE.md`, the three standalone CLI skill source files required by the build, and the four reviewed Cowork studio screenshots embedded in `docs/cowork.md`; all other QA records and agent configuration are omitted.
3. Choose a new output directory and a new report path outside that directory:

```bash
python3 scripts/export-public-tree.py --revision HEAD \
  --out _qa/public-candidate --report _qa/public-candidate-scan.json
```

The destination must not exist. The script exports tracked files only, refuses links and unsafe archive paths, normalizes source permissions, runs the personal-data scanner with offline OCR, then runs gitleaks with redacted reporting. It also checks all retained Markdown and HTML files recursively for links to excluded targets; such links fail the export. Nonzero exit means the tree is not accepted. The report records the source revision and a digest of paths, modes and contents. Existing gitleaks fingerprints for intentional test fixtures stay active: a zero configured scan does not mean a zero raw fixture count.

Dependencies: Python 3, Pillow, ffprobe, Tesseract (`eng` and `fra`) and gitleaks on `PATH`. No model, account or network is used. OCR is heuristic and currently reads the first frame of images; audio/video checks cover metadata. Review the actual public media visually.

Run `python3 scripts/check-public-links.py --root _qa/public-candidate` too for the separate file and anchor check. Re-run the fresh installation/build and first-contact CLI checks in the exported directory before using it.

The owner reviews the tree, chooses the public author identity and makes the new root commit separately. Never push a branch from the private history as the publication step.

## Candidate and published packaging

The source version in `package.json` is 2.4.0, pending publication. The Homebrew formula deliberately continues to pin the last published 2.2.0 tarball and its verified checksum. Update both only after the new tarball exists. The AUR candidate recipe also needs its final source checksum before distribution. Neither package-manager installation has been validated for this version.
