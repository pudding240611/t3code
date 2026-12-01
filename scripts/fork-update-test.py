"""Run with python3 scripts/fork-update-test.py (Python 3.12+ and OpenSSL 3)."""
import hashlib
from importlib.util import module_from_spec, spec_from_file_location
import json
from pathlib import Path
import shutil
import subprocess
import sys
import tarfile
import tempfile
import unittest
from unittest.mock import patch

sys.dont_write_bytecode = True
spec = spec_from_file_location("fork_update", Path(__file__).with_name("fork-update.py"))
up = module_from_spec(spec)
spec.loader.exec_module(up)


class ForkUpdateTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.old = "0.1.13-fork.gaa51d34f"
        self.new = "0.1.13-fork.10"
        for attr in ("VERSIONS", "STATE", "USERDATA", "KEYS"):
            path = self.root / attr
            path.mkdir()
            self.enterContext(patch.object(up, attr, path))
        (up.VERSIONS / self.old / "client").mkdir(parents=True)
        self.settings = up.USERDATA / "settings.json"
        self.status = up.VERSIONS / self.old / "client/fork-update.json"
        self.candidate = dict(buildId=10, version=self.new, size=2)
        self.enterContext(patch.object(up, "check_feed", return_value=self.candidate))
        self.enterContext(patch.object(up, "curl", return_value=json.dumps(
            dict(serverVersion=self.old, environmentId="test")
        ).encode()))
        self.stage = self.enterContext(patch.object(up, "stage"))
        self.activate = self.enterContext(patch.object(up.subprocess, "run", wraps=subprocess.run))
        self.active = self.enterContext(patch.object(up, "running_agents", return_value=False))

    def test_only_installs_current_offer_after_user_decision(self):
        for settings in ({}, {"forkRequestedBuildId": 9}, {"forkAutomaticUpdates": "true"}):
            up.save(self.settings, settings)
            up.update(None)
            self.assertEqual(up.read(self.status)["phase"], "ready")
        self.stage.assert_not_called()
        with self.assertRaisesRegex(ValueError, "newest"):
            up.update(9)
        up.save(self.settings, {"forkRequestedBuildId": 10})
        (up.VERSIONS / self.new / "client").mkdir(parents=True)
        self.activate.side_effect = lambda *a, **kw: (subprocess.CompletedProcess(a, 0, b"2048  userdata")
                                                       if "stdout" in kw else None)
        up.update(None)
        self.stage.assert_called_once_with(self.candidate)
        self.assertEqual(up.read(up.VERSIONS / self.new / "client/fork-update.json")["phase"], "current")
        # Even after the operator rolls back, do not automatically reinstall this build.
        up.save(self.settings, {"forkAutomaticUpdates": True})
        up.update(None)
        self.stage.assert_called_once()

    def test_settings_accept_server_comments_and_trailing_commas(self):
        self.settings.write_text('{"url": "https://example.invalid", /* comment */'
                                 '"x": [1,], "forkRequestedBuildId": 10, // request\n}')
        self.assertEqual(up.preference(10), "manual")
        self.assertIsNone(up.preference(9))

    def test_auto_defers_for_agent_and_honors_opt_out_during_download(self):
        up.save(self.settings, {"forkAutomaticUpdates": True})
        self.active.return_value = True
        up.update(None)
        self.stage.assert_not_called()
        self.active.return_value = False
        self.stage.side_effect = lambda _: up.save(self.settings, {"forkAutomaticUpdates": False})
        with patch.object(up.subprocess, "check_output", return_value=b"2048 userdata"):
            up.update(None)
        self.stage.assert_called_once()
        self.assertEqual(up.read(self.status)["phase"], "ready")
        self.assertFalse(up.read(up.STATE / "attempt.json"))

    def test_after_failed_auto_install_requires_explicit_retry(self):
        up.save(self.settings, {"forkAutomaticUpdates": True})
        self.stage.side_effect = ValueError("digest mismatch")
        with patch.object(up.subprocess, "check_output", return_value=b"2048 userdata"):
            with self.assertRaisesRegex(ValueError, "digest"):
                up.update(None)
            up.update(None)
            self.stage.assert_called_once()
            self.assertEqual(up.read(self.status)["phase"], "failed")
            up.save(self.settings, {"forkRequestedBuildId": 10})
            with self.assertRaisesRegex(ValueError, "digest"):
                up.update(None)
            up.update(None)
            self.assertEqual(self.stage.call_count, 2)

    def test_only_prunes_complete_updater_snapshots(self):
        directory = self.root / "snapshots"
        directory.mkdir()
        snapshots = [directory / f"20261201T00000{i}Z.12345678" for i in range(4)]
        for snapshot in snapshots:
            snapshot.mkdir()
        for snapshot in snapshots[1:]:
            (snapshot / ".activation-success").touch()
        up.prune_snapshots(directory)
        self.assertEqual(sorted(directory.iterdir()), [snapshots[0], *snapshots[2:]])

    def test_release_matches_tag_version_asset_and_digest(self):
        def release(build):
            tag = f"nas-dev-{build}"
            return dict(tag_name=tag, draft=False, name=f"0.1.13-fork.{build}",
                        assets=[dict(name=up.ASSET, size=20, digest="sha256:" + "a" * 64,
                                     browser_download_url=f"https://github.com/{up.REPO}/releases/download/{tag}/{up.ASSET}")])
        self.assertEqual(up.latest([release(9), release(10)])["buildId"], 10)
        item = release(11)
        item["name"] = "0.1.13-fork.10"
        with self.assertRaisesRegex(ValueError, "name"):
            up.latest([item])
        item = release(11)
        del item["assets"][0]["digest"]
        with self.assertRaisesRegex(ValueError, "SHA-256"):
            up.latest([item])


class ArchiveTest(unittest.TestCase):
    def test_digest_decryption_extraction_and_archive_version(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            versions = root / "versions"
            versions.mkdir()
            version = "0.1.13-fork.10"
            bundle = root / f"t3-{version}-linux-x64"
            bundle.mkdir()
            binary = bundle / "t3"
            binary.write_text(f"#!/bin/sh\necho v{version}\n")
            binary.chmod(0o755)
            archive = root / "archive.tar.gz"
            with tarfile.open(archive, "w:gz") as tar:
                tar.add(bundle, arcname=bundle.name)
            enc = root / "archive.cms"
            openssl = "openssl"
            subprocess.run([openssl, "req", "-x509", "-newkey", "rsa:2048", "-noenc",
                            "-subj", "/CN=test", "-keyout", root / "recipient.key", "-out",
                            root / "recipient.pem"], check=True, stderr=subprocess.DEVNULL)
            subprocess.run([openssl, "cms", "-encrypt", "-binary", "-aes-256-gcm", "-outform", "DER",
                            "-in", archive, "-out", enc, "-recip", root / "recipient.pem"], check=True)
            digest = hashlib.sha256(enc.read_bytes()).hexdigest()
            with patch.object(up, "KEYS", root), patch.object(up, "VERSIONS", versions), patch.object(
                up, "curl", side_effect=lambda *argv: shutil.copyfile(enc, argv[-2])
            ):
                data = dict(version=version, digest="0" * 64, url="fixture")
                with self.assertRaisesRegex(ValueError, "SHA-256"):
                    up.stage(data)
                self.assertFalse((versions / version).exists())
                data["digest"] = digest
                up.stage(data)
                up.stage(data)
                self.assertEqual((versions / version / ".fork-asset-sha256").read_text().strip(), digest)


if __name__ == "__main__":
    unittest.main()
