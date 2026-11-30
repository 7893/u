#!/usr/bin/env python3
"""Offline Nginx telemetry log analyzer (--timeline and --report). Zero DB dependency."""
import argparse
import bz2
import glob
import gzip
import json
import math
import os
import re
import sys
from collections import defaultdict
from datetime import datetime
from urllib.parse import unquote

AUTOMATED_UA_RE = re.compile(
    r"(^curl/|HeadlessChrome|Playwright|Wget/|python-urllib|python-requests|Go-http-client)",
    re.IGNORECASE,
)
TERM_CTRL_RE = re.compile(r"[\x00-\x1f\x7f-\x9f]")


def sanitize_term(s) -> str:
    return TERM_CTRL_RE.sub(" ", str("" if s is None else s))


def safe_num(val):
    if isinstance(val, bool) or val is None:
        return None
    if isinstance(val, (int, float)):
        f = float(val)
        return f if math.isfinite(f) else None
    try:
        f = float(val)
        return f if math.isfinite(f) else None
    except (TypeError, ValueError):
        return None


def _entry_epoch(d: dict) -> float:
    m = safe_num(d.get("msec"))
    if m is not None and m > 0:
        return m
    ts = d.get("ts")
    if isinstance(ts, str) and ts:
        try:
            return datetime.fromisoformat(ts).timestamp()
        except Exception:
            pass
    return 0.0


def _discover_log_archives(base_path: str):
    log_dir = os.path.dirname(base_path) or "."
    base_name = os.path.basename(base_path)
    stem, ext = os.path.splitext(base_name)
    if not os.path.isdir(log_dir):
        return []

    numbered_re = re.compile(rf"^{re.escape(base_name)}\.(\d+)(?:\.(gz|bz2))?$")
    dateext_re = re.compile(
        rf"^{re.escape(base_name)}[.-](\d{{4}})-?(\d{{2}})-?(\d{{2}})(?:\.(\d+))?(?:\.(gz|bz2))?$"
    )
    daily_re = re.compile(
        rf"^{re.escape(stem)}-(\d{{4}})-(\d{{2}})-(\d{{2}})(?:\.(\d+))?{re.escape(ext)}(?:\.(gz|bz2))?$"
    )

    found = []
    try:
        entries = list(os.scandir(log_dir))
    except OSError:
        return []

    for entry in entries:
        if not entry.is_file():
            continue
        name = entry.name
        if name == base_name:
            continue
        m = daily_re.match(name) or dateext_re.match(name)
        if m:
            day = f"{m.group(1)}-{m.group(2)}-{m.group(3)}"
            seq = int(m.group(4)) if m.group(4) else 0
            found.append(((1, day, seq, name), entry.path))
            continue
        m = numbered_re.match(name)
        if m:
            num = int(m.group(1))
            found.append(((0, f"{99999999 - num:08d}", 0, name), entry.path))

    found.sort(key=lambda item: item[0])
    return [path for _, path in found]


def _open_log_text(path: str):
    if path.endswith(".bz2"):
        return bz2.open(path, "rt", encoding="utf-8", errors="replace")
    if path.endswith(".gz"):
        return gzip.open(path, "rt", encoding="utf-8", errors="replace")
    return open(path, "r", encoding="utf-8", errors="replace")


def iter_log_lines(base_path: str, max_archives: int | None = None):
    archives = _discover_log_archives(base_path)
    if max_archives is not None and max_archives >= 0:
        archives = archives[-max_archives:] if max_archives > 0 else []
    for arch_path in archives:
        try:
            with _open_log_text(arch_path) as f:
                yield from f
        except OSError:
            continue
    if os.path.exists(base_path):
        try:
            with open(base_path, "r", encoding="utf-8", errors="replace") as f:
                yield from f
        except OSError:
            pass


def is_excluded(ua: str, ip: str, exclude_ips: set, include_automated: bool) -> bool:
    if include_automated:
        return False
    return bool((ua and AUTOMATED_UA_RE.search(ua)) or (ip in exclude_ips))


def summarize_requests(req_log: str, exclude_ips: set, include_automated: bool = False):
    downloads = defaultdict(int)
    previews = defaultdict(int)
    dl_ips = defaultdict(set)
    pv_ips = defaultdict(set)
    last_206_ts = {}

    for line in iter_log_lines(req_log):
        line = line.strip()
        if not line:
            continue
        try:
            d = json.loads(line)
        except Exception:
            continue
        if not isinstance(d, dict):
            continue
        if d.get("method") != "GET" or d.get("status") not in (200, 206):
            continue
        body_b = safe_num(d.get("body_bytes"))
        if body_b is None or body_b <= 0:
            continue
        bot_flag = safe_num(d.get("bot_flag"))
        if bot_flag is not None and bot_flag != 0:
            continue

        ip = str(d.get("ip") or "-")
        ua = str(d.get("ua") or "")
        if is_excluded(ua, ip, exclude_ips, include_automated):
            continue

        uri = unquote(str(d.get("uri") or "").split("?")[0])
        status = d.get("status")
        ts_epoch = _entry_epoch(d)

        if "/files/" in uri:
            rel = uri.split("/files/", 1)[1]
            if status == 206 and ts_epoch > 0:
                key = (ip, rel)
                prev_ts = last_206_ts.get(key)
                last_206_ts[key] = ts_epoch
                if prev_ts is not None and 0 <= (ts_epoch - prev_ts) <= 60.0:
                    continue
            downloads[rel] += 1
            dl_ips[rel].add(ip)
        elif "/view/" in uri:
            if status == 206:
                continue
            rel = uri.split("/view/", 1)[1]
            previews[rel] += 1
            pv_ips[rel].add(ip)

    return downloads, previews, dl_ips, pv_ips


def _decode_payload(raw_payload) -> dict:
    if isinstance(raw_payload, dict):
        return raw_payload
    if isinstance(raw_payload, str) and raw_payload:
        try:
            parsed = json.loads(raw_payload)
            return parsed if isinstance(parsed, dict) else {}
        except Exception:
            pass
    return {}


def parse_visitors(vis_log: str, exclude_ips: set, include_automated: bool = False):
    events = []
    profiles = {}
    for line in iter_log_lines(vis_log):
        line = line.strip()
        if not line:
            continue
        try:
            rec = json.loads(line)
        except Exception:
            continue
        if not isinstance(rec, dict):
            continue
        ip = str(rec.get("ip") or "-")
        ua = str(rec.get("ua") or "")
        if is_excluded(ua, ip, exclude_ips, include_automated):
            continue
        payload = _decode_payload(rec.get("payload"))
        ev_name = rec.get("event") or payload.get("event") or ""
        vid = rec.get("vid") or payload.get("vid") or ""
        sid = rec.get("sid") or payload.get("sid") or ""
        if payload.get("profile") and isinstance(payload["profile"], dict):
            profiles[vid or ip] = payload["profile"]
        events.append({
            "ts": rec.get("ts") or "",
            "epoch": _entry_epoch(rec),
            "ip": ip,
            "authed": bool(rec.get("authed")),
            "event": ev_name,
            "vid": vid,
            "sid": sid,
            "detail": payload.get("detail") if isinstance(payload.get("detail"), dict) else {},
            "dwell_ms": payload.get("dwell_ms"),
            "ua": ua,
            "tls": f"{rec.get('tls_proto') or '-'} / {rec.get('tls_alpn') or '-'}",
            "rtt_us": safe_num(rec.get("tcp_rtt_us")),
        })
    events.sort(key=lambda e: e["epoch"])
    return events, profiles


def format_report(req_log: str, vis_log: str, exclude_ips: set, include_automated: bool = False) -> str:
    downloads, previews, dl_ips, pv_ips = summarize_requests(req_log, exclude_ips, include_automated)
    events, profiles = parse_visitors(vis_log, exclude_ips, include_automated)
    lines = [
        f"=== Telemetry Report (events={len(events)}, profiles={len(profiles)}) ===",
        "",
        "[File Access]",
    ]
    all_files = sorted(set(downloads) | set(previews))
    if not all_files:
        lines.append("  (none)")
    for rel in all_files:
        lines.append(
            f"  {sanitize_term(rel)}: downloads={downloads[rel]} ({len(dl_ips[rel])} ip) | "
            f"previews={previews[rel]} ({len(pv_ips[rel])} ip)"
        )

    by_ev = defaultdict(int)
    for ev in events:
        by_ev[ev["event"] or "unknown"] += 1
    lines.extend(["", "[Visitor Events]"])
    for k, v in sorted(by_ev.items(), key=lambda x: (-x[1], x[0])):
        lines.append(f"  {sanitize_term(k)}: {v}")

    if profiles:
        lines.extend(["", "[Latest Profiles]"])
        for key, prof in list(profiles.items())[-5:]:
            scr = prof.get("screen") or {}
            gpu = prof.get("gpu") or {}
            lines.append(
                f"  vid={sanitize_term(key)} tz={sanitize_term(prof.get('tz'))} "
                f"screen={scr.get('w')}x{scr.get('h')}@{scr.get('dpr')} "
                f"gpu={sanitize_term(gpu.get('renderer'))}"
            )
    return "\n".join(lines)


def format_timeline(vis_log: str, exclude_ips: set, include_automated: bool = False, limit: int = 80) -> str:
    events, _ = parse_visitors(vis_log, exclude_ips, include_automated)
    recent = events[-limit:] if limit > 0 else events
    lines = [f"=== Visitor Timeline (showing {len(recent)} of {len(events)}) ==="]
    for ev in recent:
        ts = sanitize_term(ev["ts"][:19])
        vid = sanitize_term((ev["vid"] or ev["ip"])[:12])
        name = sanitize_term(ev["event"])
        detail = sanitize_term(json.dumps(ev["detail"], ensure_ascii=False)) if ev["detail"] else ""
        lines.append(f"  {ts} [{vid}] {name} {detail}".rstrip())
    return "\n".join(lines)


def main():
    p = argparse.ArgumentParser(description="Analyze @u/telemetry nginx JSONL logs.")
    p.add_argument("--root", default=os.environ.get("U_ROOT", os.getcwd()), help="Root containing logs/")
    p.add_argument("--requests-log", default="", help="Override requests.jsonl path")
    p.add_argument("--events-log", default="", help="Override visitors.jsonl path")
    p.add_argument("--exclude-ips", default="", help="Comma-separated IPs to ignore")
    p.add_argument("--include-automated", action="store_true", help="Include bots/curl/Playwright")
    p.add_argument("--timeline", action="store_true", help="Print chronological visitor event stream")
    p.add_argument("--report", action="store_true", help="Print summary report")
    p.add_argument("--limit", type=int, default=80, help="Timeline max entries")
    args = p.parse_args()

    req_log = args.requests_log or os.path.join(args.root, "logs", "requests.jsonl")
    vis_log = args.events_log or os.path.join(args.root, "logs", "visitors.jsonl")
    excl = {x.strip() for x in args.exclude_ips.split(",") if x.strip()}

    if args.timeline:
        print(format_timeline(vis_log, excl, args.include_automated, args.limit))
    else:
        print(format_report(req_log, vis_log, excl, args.include_automated))


if __name__ == "__main__":
    main()
