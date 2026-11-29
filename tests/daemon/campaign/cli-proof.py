"""Real CLI observation, no model/provider; temporary bundles removed in finally."""
import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile


def fingerprint(root):
    return {
        str(p.relative_to(root)): {
            "sha256": hashlib.sha256(p.read_bytes()).hexdigest(),
            "mtime_ns": p.stat().st_mtime_ns,
        }
        for p in sorted(root.rglob("*")) if p.is_file() and not p.is_symlink()
    }


def main():
    shared, qa, output = map(Path, sys.argv[1:])
    qa.mkdir(parents=True, exist_ok=True)
    scratch = Path(tempfile.mkdtemp(prefix="cli-proof-", dir=qa))
    isolated_shared = Path(os.environ["HOME"]) / "Videos" / "Partage"
    isolated_shared.mkdir(parents=True, exist_ok=True)
    protected = Path(tempfile.mkdtemp(prefix="export-protected-", dir=isolated_shared))
    evidence = []
    env = {**os.environ, "CODEBUDDY_AUTONOMY_CAMPAIGN": "true"}
    entry = ["node", "--import", "tsx", "src/index.ts"]
    revision = "c1c1ddde3e875a57df78fb86ec0b82f4d88f69fb"

    def cli(args, expected=0, enabled=True):
        actual_env = dict(env)
        if not enabled:
            actual_env.pop("CODEBUDDY_AUTONOMY_CAMPAIGN", None)
        result = subprocess.run(entry + args, env=actual_env, capture_output=True, text=True, timeout=120)
        assert result.returncode == expected, (args, result.returncode, result.stderr[-2000:])
        evidence.append({"command": entry + args, "exitCode": result.returncode,
                         "stdoutBytes": len(result.stdout.encode()),
                         "stdoutHash": hashlib.sha256(result.stdout.encode()).hexdigest()})
        return result

    try:
        for index, name in enumerate([
            "20261024-astra-relecture-harnais",
            "20261025-contre-revue-essai-trellis2-comfyui-natif-opus-agy",
        ]):
            source = shared / name
            before = fingerprint(source)
            store = scratch / f"store-{index}"
            args = ["autonomy", "campaign", "import", str(source), "--dir", str(store), "--source-revision", revision]
            first = json.loads(cli(args).stdout)
            log = (store / "events.jsonl").read_bytes()
            assert json.loads(cli(args).stdout) == first
            assert (store / "events.jsonl").read_bytes() == log
            status = json.loads(cli(["colab", "campaign", "status", "--dir", str(store)]).stdout)
            assert status["manifest"]["sourceRevision"]["revision"] == revision
            assert all(lot["verdict"] == "unknown" for lot in status["lots"])
            target = scratch / f"export-{index}"
            cli(["autonomy", "campaign", "export", str(target), "--dir", str(store)])
            for file in status["legacy"]["files"]:
                assert (target / file["path"]).read_bytes() == (source / file["path"]).read_bytes()
            assert fingerprint(source) == before
            evidence.append({"source": name, "states": first["states"], "sourceFiles": len(before),
                             "sourceUnchanged": True, "exportBytesIdentical": True, "duplicateImportUnchanged": True})
            # Reproduce the review's bad --dir on JSON copies, never on Partage.
            for command in ["status", "export"]:
                copy = scratch / f"bad-{index}-{command}"
                shutil.copytree(target, copy)
                original = fingerprint(copy)
                args = ["autonomy", "campaign", command]
                if command == "export":
                    args.append(str(scratch / f"bad-export-{index}"))
                bad = cli(args + ["--dir", str(copy)], expected=1)
                assert "CAMPAIGN_STORE_OVER_SOURCE" in bad.stderr
                assert fingerprint(copy) == original
                assert not (copy / "identities.json").exists()
                assert not (copy / "writer.lock").exists()
                evidence.append({"badDirCommand": command, "sourceUnchanged": True, "noKeyOrLock": True})
        # C-03: exercise the real CLI against copies under the isolated HOME.
        historical_b = protected / "lot-B"
        shutil.copytree(scratch / "export-0", historical_b)
        empty_b = protected / "lot-without-markers"
        empty_b.mkdir()
        alias = scratch / "alias-B"
        alias.symlink_to(historical_b, target_is_directory=True)
        manifest = scratch / "native.json"
        fixture = subprocess.run(
            ["node", "--import", "tsx", "--input-type=module", "-e",
             "import {fixture} from './tests/daemon/campaign/fixtures.ts'; process.stdout.write(JSON.stringify(fixture()));"],
            env=env, capture_output=True, text=True, timeout=120, check=True,
        )
        manifest.write_text(fixture.stdout)
        native = scratch / "native-store"
        cli(["autonomy", "campaign", "create", str(manifest), "--dir", str(native)])
        before_protected = fingerprint(protected)
        refused_exports = 0
        for store in [native, scratch / "store-0"]:
            for destination in [historical_b / "export", alias / "export", empty_b / "export"]:
                refused = cli(["autonomy", "campaign", "export", str(destination), "--dir", str(store)], expected=1)
                assert "CAMPAIGN_EXPORT_OVER_SOURCE" in refused.stderr
                assert not destination.exists()
                assert fingerprint(protected) == before_protected
                refused_exports += 1
        disabled_store = scratch / "disabled"
        disabled = cli(["autonomy", "campaign", "import", str(shared / "20261024-astra-relecture-harnais"),
                        "--dir", str(disabled_store), "--source-revision", revision], expected=1, enabled=False)
        assert "unknown command 'campaign'" in disabled.stderr
        assert not disabled_store.exists()
        output.parent.mkdir(parents=True, exist_ok=True)
        output.write_text(json.dumps({"sourceRevision": revision, "observations": evidence}, indent=2) + "\n")
        print("CLI_PROOF " + json.dumps({"realCliCalls": sum("command" in e for e in evidence),
              "historicalSources": 2, "badDirectoriesRefusedWithoutWrite": 4, "unsafeExportsRefusedWithoutWrite": refused_exports,
              "sourceUnchanged": True, "exportBytesIdentical": True, "flagAbsentRefused": True}))
    finally:
        shutil.rmtree(scratch)
        shutil.rmtree(protected)


if __name__ == "__main__":
    main()
