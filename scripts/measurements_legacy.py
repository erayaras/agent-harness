"""Convert the live TSV layouts to measured records without changing their source."""

from collections import defaultdict
from datetime import datetime, timedelta, timezone
from decimal import Decimal, ROUND_HALF_UP
import fcntl
from hashlib import sha256
from io import BytesIO
import json
import os
from pathlib import Path
import re
import stat
from tempfile import TemporaryDirectory

from measurements_io import (
    MeasurementError, Row, _issue, _schemas, _state, _validate_record, add_historical_outcome,
    measurements_root, utc_text,
)


# These are physical column names, including the original spaces in work-mode.
LAYOUTS = {
    "api-ledger": "at tool job item step provider model mode key input cache_read cache_write output usd attempt",
    "car-tracker-claude": "day account model calls input cache_read cache_write output thinking cost_usd calls_without_cost",
    "claude-session-index": "session kind parent project first_call title",
    "claude-sessions": "session kind parent hour model calls input cache_write_5m cache_write_1h cache_read output max_context cold_calls compactions",
    "codex-runs": "name kind start duration_s exit turn input cached uncached output reasoning result speed",
    "cold-starts": "time agent gap_min cache_write reason previous_tool trigger",
    "gate-queue": "arrival label command class wait run exit session max_process_rss_mib cpu_seconds",
    "machine-load": "time free_pct pressure swap_used_mb cpu_pct load1 cpu_temp_c gate_tickets remote_jobs booted_simulators native_builds errors",
    "memory-watch-processes": "time pid started group footprint_mb compressed_mb name detail owner",
    "memory-watch-reaper": "time event rule resource idle_min wait_min rss_mb free_pct pressure swap_pct by detail",
    "memory-watch-snapshots": (
        "time uptime_s free_pct pressure_level swap_total_mb swap_used_mb compressor_mb compressed_data_mb wired_mb free_mb "
        "load1 load5 booted_simulators android_emulators metro_servers sim_locks native_build_lock disk_free_gb jetsam_reports "
        "process_count total_footprint_mb ios_simulator_mb android_emulator_mb metro_mb xcode_build_mb gradle_java_mb "
        "codex_mb claude_cli_mb agent_commands_mb claude_desktop_mb browser_mb macos_mb other_mb errors displays "
        "display_modes windowserver_mb gpu_alloc_mb gpu_in_use_mb"
    ),
    "native-builds": (
        "date app platform profile abi worker rc duration_s min_free_memory_pct max_swap_mb output_bytes note kind "
        "peak_clang_count peak_java_mb peak_clang_mb"
    ),
    "policy-ledger": "timestamp session agent_type agent_key event document trigger tool",
    "skills-usage": "date job directive checkpoint report",
    "work-mode": "job mode implementer reviewer start_ISO end_ISO first_review defect_found_later",
}
HEADLESS = {"gate-queue", "policy-ledger"}
TIME_FIELD = {
    "api-ledger": "booked_at", "car-tracker-claude": "period_start", "claude-session-index": "first_call_at",
    "claude-sessions": "period_start", "codex-runs": "started_at", "cold-starts": "occurred_at",
    "gate-queue": "queued_at", "machine-load": "observed_at", "memory-watch-processes": "observed_at",
    "memory-watch-reaper": "observed_at", "memory-watch-snapshots": "observed_at", "native-builds": "started_at",
    "policy-ledger": "occurred_at", "skills-usage": "used_at", "work-mode": "started_at",
}
MISSING = {"", "-", "?"}
ISTANBUL = timezone(timedelta(hours=3))
LEGACY_TIME = re.compile(
    r"[0-9]{4}-[0-9]{2}-[0-9]{2}(?:[T ][0-9]{2}(?::[0-9]{2}(?::[0-9]{2}(?:\.[0-9]{1,6})?)?)?"
    r"(?:Z|[+-][0-9]{2}:[0-9]{2})?)?"
)
# The producing revision remains available even in the installed bundle and in a worktree.
WRITER_VERSION = "sha256:" + sha256(Path(__file__).read_bytes()).hexdigest()
READER_VERSION = sha256(Path(__file__).with_name("measurements_io.py").read_bytes()).hexdigest()

# Unlisted columns with the same name map directly. Special or newly derived columns are handled below.
RENAMES = {
    "api-ledger": "at=booked_at job=job_name key=key_label input=input_tokens cache_read=cache_read_tokens "
                  "cache_write=cache_write_tokens output=output_tokens usd=cost_usd attempt=attempt_id",
    "car-tracker-claude": "day=local_day calls=calls_count input=input_tokens cache_read=cache_read_tokens "
                         "cache_write=cache_write_tokens output=output_tokens thinking=thinking_tokens "
                         "calls_without_cost=calls_without_cost_count",
    "claude-session-index": "session=session_id kind=session_kind parent=parent_session_id first_call=first_call_at",
    "claude-sessions": "session=session_id kind=session_kind parent=parent_session_id hour=period_start calls=calls_count "
                       "input=input_tokens cache_write_5m=cache_write_5m_tokens cache_write_1h=cache_write_1h_tokens "
                       "cache_read=cache_read_tokens output=output_tokens max_context=max_context_tokens "
                       "cold_calls=cold_calls_count compactions=compactions_count",
    "codex-runs": "name=job_name kind=run_kind start=started_at duration_s=run_ms turn=turn_count input=input_tokens "
                  "cached=cached_input_tokens uncached=uncached_input_tokens output=output_tokens "
                  "reasoning=reasoning_tokens speed=service_tiers",
    "cold-starts": "time=occurred_at agent=agent_label gap_min=gap_ms cache_write=cache_write_tokens",
    "gate-queue": "arrival=queued_at class=job_class wait=wait_ms run=run_ms exit=exit_code session=session_label cpu_seconds=cpu_s",
    "machine-load": "time=observed_at swap_used_mb=swap_used_mib load1=load_1m remote_jobs=remote_jobs_count "
                    "native_builds=native_builds_count",
    "memory-watch-processes": "time=observed_at started=process_started_at group=process_group_label "
                             "footprint_mb=footprint_mib compressed_mb=compressed_mib name=executable_name",
    "memory-watch-reaper": "time=observed_at idle_min=idle_ms wait_min=wait_ms rss_mb=rss_mib pressure=pressure_level",
    "memory-watch-snapshots": "time=observed_at load1=load_1m load5=load_5m disk_free_gb=disk_free_gib "
                              "booted_simulators=booted_simulators_count android_emulators=android_emulators_count "
                              "metro_servers=metro_servers_count sim_locks=sim_locks_count "
                              "jetsam_reports=jetsam_reports_count displays=displays_count",
    "native-builds": "date=started_at abi=abis worker=workers_count rc=exit_code duration_s=run_ms "
                     "max_swap_mb=max_swap_mib kind=build_kind peak_java_mb=peak_java_mib peak_clang_mb=peak_clang_mib",
    "policy-ledger": "timestamp=occurred_at session=session_id_prefix agent_key=agent_id",
    "skills-usage": "date=used_at job=job_name directive=directive_paths checkpoint=checkpoint_paths report=report_paths",
    "work-mode": "job=job_name start_ISO=started_at end_ISO=ended_at",
}
RENAMES = {kind: dict(item.split("=") for item in pairs.split()) for kind, pairs in RENAMES.items()}

# Free-form text can contain a literal dash or question mark. Only these historical
# fields have producer-specific placeholders in addition to the empty string.
PLACEHOLDER_TEXT = {
    "api-ledger": {"item", "model", "key_label", "attempt_id"},
    "claude-session-index": {"parent_session_id"},
    "claude-sessions": {"parent_session_id", "model"},
    "codex-runs": {"service_tiers"},
    "cold-starts": {"previous_tool", "trigger"},
    "gate-queue": {"session_label"},
    "native-builds": {"abis", "note", "build_kind"},
    "policy-ledger": {"document", "trigger", "tool"},
    "work-mode": {"implementer", "reviewer", "first_review", "defect_found_later"},
}
MINUTES = {"gap_min", "idle_min", "wait_min"}
SECONDS = {"duration_s", "wait", "run"}


def _legacy_time(text):
    if text in MISSING:
        return None, "unknown"
    if not LEGACY_TIME.fullmatch(text):
        raise MeasurementError("unrecognized legacy timestamp")
    explicit = text.endswith("Z") or bool(re.search(r"[+-][0-9]{2}:[0-9]{2}$", text))
    value = datetime.fromisoformat(text[:-1] + "+00:00" if text.endswith("Z") else text)
    if explicit:
        return value, "observed"
    return value.replace(tzinfo=ISTANBUL), "legacy_day" if len(text) == 10 else "legacy_offset"


def _timestamp(text):
    value, _ = _legacy_time(text)
    return utc_text(value) if value is not None else None


def _shift(text, delta):
    value, _ = _legacy_time(text)
    return utc_text(value + delta)


def _array(text, sep):
    return [] if text in MISSING else text.split(sep)


def _convert_value(kind, column, field, value, schema):
    type_ = schema["type"]
    nullable = isinstance(type_, list)
    type_ = type_[0] if nullable else type_
    if schema.get("format") == "date-time":
        return _timestamp(value)
    if type_ == "array":
        return _array(value, ";" if field == "display_modes" else ",")
    if type_ == "string":
        placeholders = PLACEHOLDER_TEXT.get(kind, ())
        return None if nullable and (not value or field in placeholders and value in MISSING) else value
    if nullable and value in MISSING:
        return None
    if type_ == "integer" and (column in MINUTES or column in SECONDS):
        units = 60_000 if column in MINUTES else 1000
        return int((Decimal(value) * units).to_integral_value(rounding=ROUND_HALF_UP))
    if type_ == "integer":
        if not re.fullmatch(r"[+-]?[0-9]+", value):
            raise MeasurementError("expected an integer")
        return int(value)
    if type_ == "number":
        return float(value)
    if type_ == "boolean" and value in ("0", "1"):
        return value == "1"
    raise MeasurementError("unrecognized legacy field")


def _legacy_id(relative, line_number, raw):
    return f"tsv:{relative}:{line_number}:{sha256(raw).hexdigest()}"


# Helpers whose machine-load TSV mini pulls and files (workstation memory/pull.py), with the time from which it does:
# fleet-gate1 always; mbp recorded its own samples while it was a main machine (its last own measurements commit,
# 26 Nov 2026 22:46:19 +03:00) and is pulled since.
PULLED_SINCE = {"fleet-gate1": None, "mbp": datetime(2026, 11, 26, 19, 46, 19, tzinfo=timezone.utc)}


def _ticket(text):
    parts = text.split("|")
    if len(parts) != 3:
        raise MeasurementError("malformed machine-load gate ticket")
    label, job_class, repo = parts
    return dict(label=label, job_class=job_class, repo=None if repo in MISSING else repo)


def _convert(kind, props, cells, identity, machine, revisions, snapshots):
    executor = cells["machine"] if kind == "gate-queue" else machine
    if kind != "gate-queue" and cells["machine"] != machine:
        raise MeasurementError("machine in row does not match TSV filename")
    record = dict.fromkeys(props)
    record.update(schema_version=1, record_id=identity, file_machine=machine, recording_machine=machine,
                  executing_machine=executor, writer_name="tsv-converter", writer_version=WRITER_VERSION)
    main_time = TIME_FIELD[kind]
    renames = RENAMES[kind]
    for column, value in cells.items():
        field = renames.get(column, column)
        if kind == "memory-watch-snapshots" and column.endswith("_mb"):
            field = column[:-3] + "_mib"
        if field not in props or field == "gate_tickets":
            continue
        if (kind, field, value) in (("api-ledger", "cost_usd", "unpriced"), ("native-builds", "exit_code", "panic")):
            continue
        try:
            record[field] = _convert_value(kind, column, field, value, props[field])
        except (ValueError, ArithmeticError) as exc:
            raise MeasurementError(f"{column}: {exc}") from exc
        if field == main_time:
            _, record["time_basis"] = _legacy_time(value)

    if kind == "gate-queue":
        record["row_type"] = "execution"
        if record["queued_at"] is not None and record["wait_ms"] is not None:
            record["started_at"] = _shift(record["queued_at"], timedelta(milliseconds=record["wait_ms"]))
            if record["run_ms"] is not None:
                record["ended_at"] = _shift(record["started_at"], timedelta(milliseconds=record["run_ms"]))
    elif kind == "native-builds":
        record["build_id"] = identity
        if cells["rc"] == "panic":
            record.update(failure_class="unknown", error_excerpt="panic")
    elif kind == "car-tracker-claude":
        local_day = cells["day"]
        if not re.fullmatch(r"[0-9]{4}-[0-9]{2}-[0-9]{2}", local_day):
            raise MeasurementError("day: expected an Istanbul calendar day")
        value, basis = _legacy_time(local_day)
        record.update(period_start=utc_text(value), period_end=utc_text(value + timedelta(days=1)),
                      revision=0, deleted=False, time_basis=basis)
    elif kind == "claude-sessions" and record["period_start"] is not None:
        record["period_end"] = _shift(record["period_start"], timedelta(hours=1))
    elif kind == "claude-session-index":
        key = (record["project"], record["session_id"])
        record["revision"] = revisions[key]
        revisions[key] += 1
    elif kind == "codex-runs":
        exit_ = cells["exit"]
        if re.fullmatch(r"[+-]?[0-9]+", exit_):
            record["exit_code"] = int(exit_)
        elif exit_ not in MISSING:
            record["exit_text"] = exit_
            if re.fullmatch(r"exit=[+-]?[0-9]+", exit_):
                record["exit_code"] = int(exit_.split("=")[1])
    elif kind == "work-mode":
        record.update(job_family=re.sub(r"-t[0-9]+$", "", record["job_name"]), operation="snapshot",
                      work_run_id=identity, revision=0)
    elif kind == "machine-load":
        record.update(event_type="sample", gate_tickets=[_ticket(text) for text in _array(cells["gate_tickets"], ";")])
        observed, _ = _legacy_time(cells["time"])
        if machine in PULLED_SINCE and (PULLED_SINCE[machine] is None or
                                        (observed is not None and observed >= PULLED_SINCE[machine])):
            record["recording_machine"] = "mini"
        if machine == "fleet-gate1":
            if cells["pressure"] not in MISSING:
                record["memory_psi_some_avg10_pct"] = float(cells["pressure"])
        else:
            if cells["pressure"] not in MISSING:
                record["pressure_level"] = _convert_value(kind, "pressure", "pressure_level", cells["pressure"],
                                                          props["pressure_level"])
            record["booted_simulator_ids"] = _array(cells["booted_simulators"], ",")
    elif kind == "memory-watch-snapshots":
        record["snapshot_id"] = identity
    elif kind == "memory-watch-processes":
        record["snapshot_id"] = snapshots.get(record["observed_at"])

    record["record_at"] = record[main_time]
    return record


def _problem(code, relative, line, offset, message):
    return dict(code=code, path=str(relative), line=line, offset=offset, message=str(message))


def _replay_issue(issue, strict, diagnostic):
    if issue["code"] == "legacy-non-data":
        if diagnostic is not None:
            diagnostic(issue)
    else:
        _issue(diagnostic, strict, **issue)


def _accepts_width(kind, width, cols):
    if kind == "gate-queue":
        return width in (8, 9, 11)
    if kind == "memory-watch-processes":
        return width in (9, 10)
    if kind == "work-mode":
        return width in (7, 8, 9)
    return width == len(cols)


def _snapshot_index(kind, root, source, reader):
    path = root / "memory-watch-snapshots" / source.name
    unique = {}
    if kind == "memory-watch-processes" and path.is_file() and not path.is_symlink() and not path.parent.is_symlink():
        for row in reader(path):
            stamp = row["observed_at"]
            unique[stamp] = None if stamp in unique else row["snapshot_id"]
    return unique


def _snapshot_rows(root, path):
    return iter_legacy("memory-watch-snapshots", path, root=root, diagnostic=lambda issue: None)


def iter_legacy(kind, path, *, root=None, strict=False, diagnostic=None):
    """Read one live TSV with physical provenance and a stable conversion ID.

    Diagnostics identify every reject and recognized non-data line. The converter
    can recover the exact raw bytes from the source and offset before sealing it.
    """
    root = measurements_root(root)
    path = Path(path)
    if not path.is_absolute():
        path = root / path
    relative = path.relative_to(root)
    if kind not in LAYOUTS or len(relative.parts) != 2 or relative.parts[0] != kind or path.suffix != ".tsv":
        raise MeasurementError(f"{relative}: expected a live {kind} TSV source")
    branches = _schemas(root, kind)
    props = branches[1]["properties"]
    machine = path.stem
    if machine not in props["file_machine"]["enum"]:
        raise MeasurementError(f"{relative}: unregistered TSV file machine")
    if path.is_symlink() or path.parent.is_symlink() or not path.is_file():
        raise MeasurementError(f"{relative}: expected a regular TSV source")
    snapshots = _snapshot_index(kind, root, path, lambda snapshot: _snapshot_rows(root, snapshot))
    with path.open("rb") as stream:
        for event in _convert_lines(kind, stream, relative, branches, defaultdict(int), snapshots):
            if isinstance(event, Row):
                yield event
            else:
                _replay_issue(event, strict, diagnostic)


def _convert_lines(kind, stream, relative, branches, revisions, snapshots, number=0, offset=0):
    props = branches[1]["properties"]
    machine = relative.stem
    columns = ("machine", *LAYOUTS[kind].split())
    header = tuple(col.replace("_", " ") if kind == "work-mode" else col for col in columns)
    for number, full_line in enumerate(stream, number + 1):
        start = offset
        offset += len(full_line)
        if not full_line.endswith(b"\n"):
            yield _problem("legacy-torn-tail", relative, number, start, "missing final LF")
            return
        raw = full_line[:-1]
        try:
            if b"\r" in raw:
                raise MeasurementError("raw carriage return in legacy row")
            values = tuple(raw.decode("utf-8").split("\t"))
            if not raw:
                yield _problem("legacy-non-data", relative, number, start, "blank line")
                continue
            if kind == "cold-starts" and values[0] == machine and (
                len(values) == 2 and not values[1] or len(values) >= 2 and values[1].startswith("#")
            ):
                yield _problem("legacy-non-data", relative, number, start, "cold-start report summary")
                continue
            if values[0] == "machine" and kind not in HEADLESS:
                if values != header[:len(values)] or not _accepts_width(kind, len(values), columns):
                    raise MeasurementError("unrecognized TSV header")
                yield _problem("legacy-non-data", relative, number, start, "header")
                continue
            if kind == "api-ledger" and machine == "mbp" and len(values) == 17 and values[14] == "unpriced" and not values[16]:
                values = values[:-1]
            if not _accepts_width(kind, len(values), columns):
                raise MeasurementError(f"unrecognized TSV width {len(values)}")
            cells = dict(zip(columns, values + ("",) * (len(columns) - len(values))))
            identity = _legacy_id(relative, number, raw)
            record = _convert(kind, props, cells, identity, machine, revisions, snapshots)
            _validate_record(kind, record, branches)
        except (ValueError, ArithmeticError) as exc:
            yield _problem("legacy-reject", relative, number, start, exc)
        else:
            yield Row(record, dict(path=str(relative), line=number, offset=start, format="tsv"))


def _json_bytes(value):
    return json.dumps(value, ensure_ascii=False, separators=(",", ":")).encode("utf-8")


def _cache_path(root, relative):
    cache = _state(root) / "legacy-cache" / relative.with_suffix(".cache")
    if cache.parent.resolve() != cache.parent:
        raise MeasurementError("Linked legacy cache directory")
    return cache


def _open_regular(path):
    stream = os.fdopen(os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), "rb")
    if not stat.S_ISREG(os.fstat(stream.fileno()).st_mode):
        stream.close()
        raise MeasurementError(f"{path}: expected a regular file")
    return stream


def _load_cache(cache, signature, info, source):
    """Check the entire entry before trusting its metadata, payload or converter state."""
    try:
        with _open_regular(cache) as stream:
            data = stream.read()
        if data[64:65] != b"\n" or sha256(memoryview(data)[65:]).hexdigest().encode() != data[:64]:
            return None
        end = data.index(b"\n", 65)
        shape, device, inode, seen_size, tail_digest, offset, digest, number, counters = json.loads(data[65:end])
        if ((shape, device, inode) != (signature, info.st_dev, info.st_ino)
                or not 0 <= offset <= seen_size <= len(source) or offset and source[offset - 1] != 10):
            return None
        raw = memoryview(source)
        if seen_size > offset and sha256(raw[offset:seen_size]).hexdigest() != tail_digest:
            return None
        prefix = sha256(raw[:offset])
        if prefix.hexdigest() != digest:
            return None
        revisions = defaultdict(int, ((tuple(key), count) for key, count in counters))
        return data, end + 1, offset, number, revisions, prefix, seen_size
    except (OSError, ValueError, TypeError, RecursionError):
        return None


def _publish_cache(cache, source, info, header, previous, delta):
    # Prepare the complete entry, then serialize only publication. A reader of an
    # older source snapshot cannot replace the cache for a newer append.
    try:
        cache.parent.mkdir(parents=True, mode=0o700, exist_ok=True)
        with TemporaryDirectory(dir=cache.parent, prefix=".legacy-") as temporary:
            staged = Path(temporary) / "cache"
            checksum = sha256(header)
            checksum.update(previous)
            checksum.update(delta)
            with staged.open("wb") as stream:
                stream.write(checksum.hexdigest().encode() + b"\n")
                stream.write(header)
                stream.write(previous)
                stream.write(delta)
            lock = os.open(cache.with_suffix(".lock"), os.O_CREAT | os.O_WRONLY | os.O_NOFOLLOW | os.O_NONBLOCK, 0o600)
            with os.fdopen(lock, "wb") as stream:
                if not stat.S_ISREG(os.fstat(stream.fileno()).st_mode):
                    return
                fcntl.flock(stream, fcntl.LOCK_EX)
                current = os.lstat(source)
                if (current.st_dev, current.st_ino, current.st_size, current.st_mtime_ns, current.st_ctime_ns) == (
                    info.st_dev, info.st_ino, info.st_size, info.st_mtime_ns, info.st_ctime_ns
                ):
                    os.replace(staged, cache)
    except OSError:
        # State is disposable. Failure to publish must not hide readable history.
        pass


def _cache_events(data, start, lower, upper, include_undated, strict, diagnostic, encoded):
    while start < len(data):
        end = data.index(b"\n", start)
        if data[start] == 33:  # !
            _replay_issue(json.loads(data[start + 2:end]), strict, diagnostic)
        else:
            payload = start + 2 if data[start] == 45 else start + 28  # "-" marks undated rows.
            if payload == start + 2:
                selected = include_undated
            else:
                stamp = data[start:payload - 1]
                selected = (lower is None or lower <= stamp) and (upper is None or stamp < upper)
            if selected:
                if encoded:
                    yield data[payload:end + 1]
                else:
                    item = json.loads(data[payload:end])
                    yield Row(item["record"], item["source"])
        start = end + 1


def _read_legacy(kind, path, root, branches, strict, diagnostic, lower=None, upper=None, include_undated=True,
                 *, encoded=False):
    relative = path.relative_to(root)
    try:
        cache = _cache_path(root, relative)
    except (OSError, ValueError, RuntimeError):
        yield from iter_legacy(kind, path, root=root, strict=strict, diagnostic=diagnostic)
        return
    props = branches[1]["properties"]
    if kind not in LAYOUTS or path.stem not in props["file_machine"]["enum"]:
        yield from iter_legacy(kind, path, root=root, strict=strict, diagnostic=diagnostic)
        return
    snapshots = _snapshot_index(kind, root, path, lambda snapshot: _read_legacy(
        "memory-watch-snapshots", snapshot, root, _schemas(root, "memory-watch-snapshots"), False, lambda issue: None))
    signature = sha256(_json_bytes([WRITER_VERSION, READER_VERSION, branches, sorted(snapshots.items())])).hexdigest()

    with _open_regular(path) as stream:
        info = os.fstat(stream.fileno())
        # Capture one finite snapshot even if a writer keeps appending.
        source = stream.read(info.st_size)
    cached = _load_cache(cache, signature, info, source)
    if cached is None:
        data, start, offset, number, revisions, prefix, seen_size = b"", 0, 0, 0, defaultdict(int), sha256(), 0
    else:
        data, start, offset, number, revisions, prefix, seen_size = cached

    complete = max(offset, source.rfind(b"\n", offset) + 1)
    delta = b""
    if cached is None or len(source) > seen_size:
        suffix = source[offset:complete]
        output = BytesIO()
        for event in _convert_lines(kind, BytesIO(suffix), relative, branches, revisions, snapshots, number, offset):
            if isinstance(event, Row):
                at = event["record_at"]
                stamp = (at[:-1] + "000Z").encode("ascii") if at is not None else b"-"
                line = json.dumps(dict(record=add_historical_outcome(kind, event), source=event.source),
                                  ensure_ascii=False).encode("utf-8")
                output.write(stamp + b"\t" + line + b"\n")
            else:
                output.write(b"!\t" + _json_bytes(event) + b"\n")
            number += 1
        delta = output.getvalue()
        prefix.update(suffix)
        tail_digest = sha256(memoryview(source)[complete:]).hexdigest() if complete < len(source) else None
        header = _json_bytes([
            signature, info.st_dev, info.st_ino, len(source), tail_digest, complete, prefix.hexdigest(), number,
            list(revisions.items()),
        ]) + b"\n"
        _publish_cache(cache, path, info, header, memoryview(data)[start:], delta)

    lower, upper = (bound.isoformat(timespec="microseconds").replace("+00:00", "Z").encode("ascii")
                    if bound is not None else None for bound in (lower, upper))
    yield from _cache_events(data, start, lower, upper, include_undated, strict, diagnostic, encoded)
    yield from _cache_events(delta, 0, lower, upper, include_undated, strict, diagnostic, encoded)
    if complete < len(source):
        _issue(diagnostic, strict, "legacy-torn-tail", relative, number + 1, complete, "missing final LF")
