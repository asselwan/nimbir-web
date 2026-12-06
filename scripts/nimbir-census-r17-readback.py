#!/usr/bin/env python3
"""Nimbir census r17 — live readback (read-only).

Founder ask efef00f3ff83915c68e8 ("funlly mined and ingested rcms library so we know
nimbirs final form", prm_82deb90d v189). Companion to
`scripts/nimbir-census-r17-rcms-library-completion.sql` and
`nimbir-census-r17-rcms-library-completion-2026-12-06.md`.

Every value printed here is OBSERVED, never written:
  * database values come from one READ ONLY REPEATABLE READ transaction inside the
    `recall-pg16-beelink` container on database `relay`, entered with
    `SET LOCAL ROLE aule_recall_ro` (no write privilege);
  * host values come from read-only reads of /proc, df(1) and systemd properties;
  * the aule values come from a read-only ssh hop.

No claim id, member id, MRN, file name, file path, payer row or document text is read
or printed. Only counts, byte volumes and unit states are.

Usage:
  nimbir-census-r17-readback.py coverage   # library / mined-coverage census
  nimbir-census-r17-readback.py mined      # just the mined landed-SHA count
  nimbir-census-r17-readback.py spine      # claims-spine row counts
  nimbir-census-r17-readback.py ops        # ops readback (mount, hold, disk, queue)
  nimbir-census-r17-readback.py all
"""
import json
import os
import shlex
import subprocess
import sys

CONTAINER = os.environ.get("NIMBIR_PG_CONTAINER", "recall-pg16-beelink")
DBNAME = os.environ.get("NIMBIR_PG_DB", "relay")
PGUSER = os.environ.get("NIMBIR_PG_USER", "relay")
ROLE = os.environ.get("NIMBIR_PG_ROLE", "aule_recall_ro")
AULE = os.environ.get("NIMBIR_AULE_HOST", "aule")

TIMEOUT = 110


def _run(argv, timeout=TIMEOUT, stdin=None):
    try:
        r = subprocess.run(argv, capture_output=True, text=True, timeout=timeout, input=stdin)
        return r.returncode, (r.stdout or "") + (r.stderr or "")
    except subprocess.TimeoutExpired:
        return 124, "TIMEOUT"
    except Exception as exc:  # never crash a readback
        return 125, f"{type(exc).__name__}: {exc}"


def sql(statements):
    """Run statements in one READ ONLY REPEATABLE READ transaction under the read-only role."""
    body = "\n".join(statements)
    script = (
        "begin transaction isolation level repeatable read read only;\n"
        f"set local role {ROLE};\n"
        "set local statement_timeout = '90s';\n"
        f"{body}\n"
        "rollback;\n"
    )
    rc, out = _run(
        ["docker", "exec", "-i", CONTAINER, "psql", "-U", PGUSER, "-d", DBNAME,
         "-X", "-At", "-F", "|", "-v", "ON_ERROR_STOP=1", "-f", "-"],
        timeout=TIMEOUT, stdin=script,
    )
    if rc != 0:
        raise SystemExit(f"psql failed rc={rc}: {out.strip()[:400]}")
    rows = []
    for line in out.splitlines():
        line = line.strip()
        if not line or line in ("BEGIN", "SET", "ROLLBACK"):
            continue
        rows.append(line.split("|"))
    return rows


def coverage():
    rows = sql([
        "select 'coverage' as metric, count(*)::text as landed_sha,"
        " count(*) filter (where mined)::text as mined_sha,"
        " count(*) filter (where not mined)::text as unmined_sha,"
        " round(100.0 * count(*) filter (where mined) / nullif(count(*),0), 3)::text as mined_pct,"
        " sum(size_bytes) filter (where mined)::text as mined_bytes,"
        " sum(size_bytes) filter (where not mined)::text as unmined_bytes"
        " from (select l.sha256, coalesce(l.size_bytes,0) as size_bytes,"
        "   (k.file_sha256 is not null) as mined"
        "  from refinery.rcms_landed l"
        "  left join (select file_sha256 from refinery.doc_text"
        "             union select file_sha256 from refinery.xml_files) k"
        "    on k.file_sha256 = l.sha256) s;",
        "select 'doc_text_rows', count(*)::text from refinery.doc_text;",
        "select 'xml_files_rows', count(*)::text from refinery.xml_files;",
    ])
    for row in rows:
        if row[0] == "coverage":
            print(f"landed_sha={row[1]}")
            print(f"mined_sha={row[2]}")
            print(f"unmined_sha={row[3]}")
            print(f"mined_pct={row[4]}")
            print(f"mined_bytes={row[5]}")
            print(f"unmined_bytes={row[6]}")
        elif row[0] == "doc_text_rows":
            print(f"doc_text_rows={row[1]}")
        elif row[0] == "xml_files_rows":
            print(f"xml_files_rows={row[1]}")


def mined():
    """Print only the mined landed-SHA count, so a proof can assert on it directly."""
    rows = sql([
        "select 'mined_sha', count(*)::text from ("
        " select l.sha256 from refinery.rcms_landed l"
        "  where exists (select 1 from refinery.doc_text d where d.file_sha256 = l.sha256)"
        "     or exists (select 1 from refinery.xml_files x where x.file_sha256 = l.sha256)"
        ") s;",
    ])
    for row in rows:
        print(f"mined_sha={row[1]}")


def spine():
    tables = ["cs_claims", "cs_diagnoses", "cs_activities", "ra_claims", "ra_activities"]
    body = " union all ".join(
        f"select '{t}' as metric, count(*)::text from refinery.{t}" for t in tables
    )
    for row in sql([body]):
        print(f"spine_{row[0]}_rows={row[1]}")


def ops():
    rc, out = _run(["df", "-B1", "--output=avail", "/"])
    free = out.strip().splitlines()[-1].strip() if rc == 0 else "unknown"
    print(f"beelink_root_free_bytes={free}")
    rc, out = _run(["cat", "/proc/loadavg"])
    print(f"beelink_loadavg={out.strip()}")
    rc, out = _run(["sh", "-c", "cat /tmp/aule-recall-beelink-hold 2>/dev/null || true"])
    hold = out.strip().splitlines()[-1].strip() if out.strip() else "none"
    print(f"recall_disk_hold={hold}")
    rc, out = _run([
        "ssh", "-o", "BatchMode=yes", "-o", "ConnectTimeout=8", AULE,
        "mountpoint -q /mnt/aman && echo mounted || echo unmounted;"
        " systemctl show mnt-aman.automount -p ActiveState --value 2>/dev/null;"
        " cut -d' ' -f1 /proc/loadavg",
    ])
    parts = [p.strip() for p in out.strip().splitlines() if p.strip()]
    if parts:
        print(f"aule_aman_mount={parts[0]}")
    if len(parts) > 1:
        print(f"aule_automount_state={parts[1]}")
    if len(parts) > 2:
        print(f"aule_load1={parts[2]}")
    # Aman is a different machine: its load is what the aule guard reads, and it is the
    # number that decides whether the mining lanes are allowed to run.
    rc, out = _run([
        "ssh", "-o", "BatchMode=yes", "-o", "ConnectTimeout=8", AULE,
        "ssh -o BatchMode=yes -o ConnectTimeout=6 aman"
        " \"cut -d' ' -f1 /proc/loadavg; grep -m 1 MemAvailable /proc/meminfo\"",
    ])
    parts = [p.strip() for p in out.strip().splitlines() if p.strip() and p.strip().startswith(("6", "7", "8", "9", "1", "2", "3", "4", "5", "0", "Mem"))]
    if parts:
        print(f"aman_load1={parts[0]}")
    if len(parts) > 1:
        print(f"aman_mem_available_kb={parts[1].split()[-2]}")


def queue():
    rows = sql([
        "select 'queue_' || state, count(*)::text from refinery.mine_queue"
        " where priority between 20 and 100 group by state order by 1;",
    ])
    for row in rows:
        print(f"{row[0]}={row[1]}")


MODES = {"coverage": coverage, "mined": mined, "spine": spine, "ops": ops, "queue": queue}

if __name__ == "__main__":
    wanted = sys.argv[1:] or ["all"]
    names = list(MODES) if "all" in wanted else wanted
    for name in names:
        if name not in MODES:
            raise SystemExit(f"unknown mode: {name}")
        MODES[name]()
