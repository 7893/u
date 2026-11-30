import gzip
import json
import os
import sys
import tempfile
import unittest

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "cli"))
import timeline


class TelemetryCliTests(unittest.TestCase):
    def test_report_and_timeline_include_rotated_gz_and_live_logs(self):
        with tempfile.TemporaryDirectory() as tmp:
            logs_dir = os.path.join(tmp, "logs")
            os.makedirs(logs_dir)
            req_live = os.path.join(logs_dir, "requests.jsonl")
            req_arch = os.path.join(logs_dir, "requests.jsonl.0.gz")
            vis_live = os.path.join(logs_dir, "visitors.jsonl")

            with gzip.open(req_arch, "wt", encoding="utf-8") as f:
                f.write(json.dumps({
                    "ts": "2026-11-29T10:00:00+08:00",
                    "msec": 1000,
                    "ip": "1.2.3.4",
                    "method": "GET",
                    "uri": "/u/files/batch/doc.pdf",
                    "status": 200,
                    "body_bytes": 4096,
                    "bot_flag": 0,
                    "ua": "Mozilla/5.0",
                }) + "\n")

            with open(req_live, "w", encoding="utf-8") as f:
                f.write(json.dumps({
                    "ts": "2026-11-30T10:00:00+08:00",
                    "msec": 2000,
                    "ip": "1.2.3.4",
                    "method": "GET",
                    "uri": "/u/view/batch/doc.pdf",
                    "status": 200,
                    "body_bytes": 1024,
                    "bot_flag": 0,
                    "ua": "Mozilla/5.0",
                }) + "\n")
                # Automated UA filtered by default
                f.write(json.dumps({
                    "ts": "2026-11-30T10:01:00+08:00",
                    "msec": 2060,
                    "ip": "1.2.3.5",
                    "method": "GET",
                    "uri": "/u/files/batch/doc.pdf",
                    "status": 200,
                    "body_bytes": 4096,
                    "bot_flag": 0,
                    "ua": "curl/8.0",
                }) + "\n")

            with open(vis_live, "w", encoding="utf-8") as f:
                f.write(json.dumps({
                    "ts": "2026-11-30T10:00:01+08:00",
                    "msec": 2001,
                    "ip": "1.2.3.4",
                    "event": "auth_ok",
                    "vid": "v1234567890ab",
                    "sid": "s12345678",
                    "authed": 1,
                    "ua": "Mozilla/5.0",
                    "payload": json.dumps({"event": "auth_ok", "detail": {"role": "friend"}}),
                }) + "\n")

            rep = timeline.format_report(req_live, vis_live, set(), False)
            self.assertIn("batch/doc.pdf: downloads=1 (1 ip) | previews=1 (1 ip)", rep)
            self.assertIn("auth_ok: 1", rep)

            tl = timeline.format_timeline(vis_live, set(), False, 10)
            self.assertIn("[v1234567890a] auth_ok", tl)


if __name__ == "__main__":
    unittest.main()
