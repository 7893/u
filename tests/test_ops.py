#!/usr/bin/env python3
"""Unit tests for tools/commit_batch.py and tools/publish_batch.py."""

import hashlib
import importlib.util
import json
import os
import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "tools"))


def load_module(name: str, rel_path: str):
    spec = importlib.util.spec_from_file_location(name, ROOT / rel_path)
    mod = importlib.util.module_from_spec(spec)
    assert spec and spec.loader
    spec.loader.exec_module(mod)
    return mod


class CommitBatchTests(unittest.TestCase):
    def setUp(self):
        self.mod = load_module("u_commit_batch", "tools/commit_batch.py")
        self.uid = os.getuid()
        self.gid = os.getgid()

    def _make_stage(self, root: Path, release_name: str, batch_id: str, content: bytes, bad_hash: bool = False):
        stage = root / f".u_pub.{release_name}"
        (stage / "files").mkdir(parents=True)
        fname = "sample.pdf"
        (stage / "files" / fname).write_bytes(content)
        digest = "0" * 64 if bad_hash else hashlib.sha256(content).hexdigest()
        req = {
            "batch": {
                "id": batch_id,
                "date": "2026-11-25",
                "title": "Test",
                "status": "latest",
                "lang_badge": "EN",
                "summary": "1 file",
                "files": [
                    {
                        "name": fname,
                        "path": f"batches/{batch_id}/{fname}",
                        "ext": "PDF",
                        "bytes": len(content),
                        "preview": True,
                    }
                ],
            },
            "keep_latest": False,
            "checksums": {fname: digest},
        }
        (stage / "batch.json").write_text(json.dumps(req), encoding="utf-8")
        return stage

    def test_commit_replaces_manifest_removes_gz_and_prunes_old_releases(self):
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            base = root / "u"
            (base / "public").mkdir(parents=True)
            (base / "data" / "deliverables" / "batches").mkdir(parents=True)
            (base / "public" / "manifest.json").write_text(
                json.dumps({"version": 1, "updated_at": "", "batches": [], "references": []}),
                encoding="utf-8",
            )
            (base / "public" / "manifest.json.gz").write_bytes(b"stale-gz")

            for idx, rel in enumerate(("rel001", "rel002", "rel003")):
                stage = self._make_stage(root, rel, "demo", f"payload-{idx}".encode())
                self.mod.commit_batch(base, stage, self.uid, self.gid, keep_releases=2)

            self.assertFalse((base / "public" / "manifest.json.gz").exists())
            live = json.loads((base / "public" / "manifest.json").read_text(encoding="utf-8"))
            self.assertEqual(live["batches"][0]["files"][0]["path"], "batches/demo/rel003/sample.pdf")

            batch_dir = base / "data" / "deliverables" / "batches" / "demo"
            remaining = sorted(p.name for p in batch_dir.iterdir() if p.is_dir())
            self.assertEqual(remaining, ["rel002", "rel003"])
            self.assertTrue((base / "data" / ".manifest-history" / "rel003.json").is_file())

    def test_commit_to_friend_space_writes_space_directory(self):
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            base = root / "u"
            (base / "public").mkdir(parents=True)
            stage = self._make_stage(root, "rel001", "demo", b"bob-payload")
            self.mod.commit_batch(base, stage, self.uid, self.gid, keep_releases=2, space_id="bob")

            space_manifest = json.loads((base / "data" / "spaces" / "bob" / "manifest.json").read_text(encoding="utf-8"))
            self.assertEqual(space_manifest["batches"][0]["files"][0]["path"], "batches/demo/rel001/sample.pdf")
            self.assertTrue((base / "data" / "spaces" / "bob" / "deliverables" / "batches" / "demo" / "rel001" / "sample.pdf").is_file())

    def test_checksum_mismatch_aborts_without_modifying_manifest(self):
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            base = root / "u"
            (base / "public").mkdir(parents=True)
            (base / "data" / "deliverables" / "batches").mkdir(parents=True)
            orig = '{"version": 1, "batches": [], "references": []}\n'
            (base / "public" / "manifest.json").write_text(orig, encoding="utf-8")

            stage = self._make_stage(root, "bad001", "demo", b"real-data", bad_hash=True)
            with self.assertRaises(ValueError):
                self.mod.commit_batch(base, stage, self.uid, self.gid)

            self.assertEqual((base / "public" / "manifest.json").read_text(encoding="utf-8"), orig)
            self.assertFalse((base / "data" / "deliverables" / "batches" / "demo" / "bad001").exists())


class PublishHelpersTests(unittest.TestCase):
    def test_safe_filename_sanitizes_and_strips_upload_prefix(self):
        pub = load_module("u_publish_batch", "tools/publish_batch.py")
        self.assertEqual(
            pub.safe_filename("20261124_000324_81d625_My Report (v2).pdf"),
            "My_Report_v2.pdf",
        )
        fallback = pub.safe_filename("....")
        self.assertTrue(fallback.startswith("file_"))


if __name__ == "__main__":
    unittest.main()
