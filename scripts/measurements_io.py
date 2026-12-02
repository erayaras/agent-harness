"""Shared JSON Lines runtime for the fleet measurement repository."""

import argparse
from contextlib import contextmanager
from datetime import date, datetime, timezone
import fcntl
from functools import lru_cache
from hashlib import sha256
import json
import math
import os
from pathlib import Path
import re
import stat
import sys
import tempfile
import time


MAX_LINE_BYTES = 8192
# A helper attempt's progress series holds at most this many intervals; the writer merges pairs beyond it.
PROGRESS_INTERVALS = 256
UNDATED_DAY = "1970-01-01"
NAME = re.compile(r"[a-z0-9][a-z0-9-]*")


class MeasurementError(ValueError):
    """An invalid measurement, partition or publication attempt."""


class Row(dict):
    """A typed record with provenance that is excluded from serialization."""

    def __init__(self, record, source):
        super().__init__(record)
        self.source = source


def measurements_root(root=None):
    return Path(root or os.environ.get("MEASUREMENTS_DIR") or Path.home() / "Projects/measurements").resolve()


def _name(value):
    if not isinstance(value, str) or not NAME.fullmatch(value):
        raise MeasurementError(f"Invalid measurement name {value!r}")
    return value


def _members(pairs):
    result = {}
    for key, value in pairs:
        if key in result:
            raise MeasurementError(f"Duplicate JSON member {key!r}")
        result[key] = value
    return result


def _nonfinite(value):
    raise MeasurementError(f"Nonfinite JSON number {value}")


def decode_json(raw):
    return json.loads(raw.decode("utf-8"), object_pairs_hook=_members, parse_constant=_nonfinite)


_FIELD_KEYWORDS = {
    "object": {"properties", "required", "additionalProperties"},
    "array": {"items"},
    "integer": {"minimum", "maximum"},
    "number": {"minimum", "maximum"},
    "string": {"minLength", "pattern", "format"},
    "boolean": set(),
}


def _check_keywords(schema, allowed):
    unknown = schema.keys() - allowed
    if unknown:
        raise MeasurementError(f"Unsupported schema keywords: {', '.join(sorted(unknown))}")


def _check_field_schema(schema):
    kinds = schema["type"]
    kinds = [kinds] if isinstance(kinds, str) else kinds
    if kinds[0] not in _FIELD_KEYWORDS or kinds[1:] not in ([], ["null"]):
        raise MeasurementError(f"Unsupported schema type {kinds!r}")
    _check_keywords(schema, {"type", "enum"} | _FIELD_KEYWORDS[kinds[0]])
    if "format" in schema and schema["format"] not in ("date", "date-time"):
        raise MeasurementError(f"Unsupported schema format {schema['format']!r}")
    if kinds[0] == "object":
        if schema["additionalProperties"] is not False:
            raise MeasurementError("Only additionalProperties=false is supported")
        for child in schema["properties"].values():
            _check_field_schema(child)
    elif kinds[0] == "array":
        _check_field_schema(schema["items"])


def check_schema(schema):
    """Reject schema vocabulary that the stdlib validator does not implement."""
    _check_keywords(schema, {"$schema", "$id", "$defs", "oneOf"})
    for item in schema["oneOf"]:
        _check_keywords(item, {"$ref"})
        if not re.fullmatch(r"#/\$defs/v[1-9][0-9]*", item["$ref"]):
            raise MeasurementError(f"Unsupported schema reference {item['$ref']!r}")
    for branch in schema["$defs"].values():
        _check_field_schema(branch)


@lru_cache(maxsize=64)
def _schema_file(path, signature):
    schema = decode_json(path.read_bytes())
    check_schema(schema)
    # This shape selects one branch without testing every historical version.
    branches = {}
    for item in schema["oneOf"]:
        branch = schema["$defs"][item["$ref"].split("/")[-1]]
        version, = branch["properties"]["schema_version"]["enum"]
        if type(version) is not int or version in branches:
            raise MeasurementError(f"Invalid schema version branch in {path}")
        branches[version] = branch
    return branches


def _schemas(root, kind):
    name = f"{_name(kind)}.schema.json"
    # The measurements root's schemas folder is the only schema source; a root without it is refused.
    path = root / "schemas" / name
    try:
        info = path.stat()
    except FileNotFoundError as exc:
        raise MeasurementError(f"No schema for {kind!r} at {path}") from exc
    return _schema_file(path, (info.st_ino, info.st_mtime_ns, info.st_size))


def _integer(value):
    if isinstance(value, bool):
        return False
    return isinstance(value, int) or isinstance(value, float) and value.is_integer()


def _number(value):
    if isinstance(value, bool):
        return False
    if isinstance(value, (int, float)):
        try:
            return math.isfinite(value)
        except OverflowError:
            return False
    return False


_TYPE_CHECKS = {
    "null": lambda x: x is None,
    "boolean": lambda x: isinstance(x, bool),
    "integer": _integer,
    "number": _number,
    "string": lambda x: isinstance(x, str),
    "object": lambda x: isinstance(x, dict),
    "array": lambda x: isinstance(x, list),
}


def _validate(schema, value, path):
    kinds = schema["type"]
    if isinstance(kinds, str):
        kinds = [kinds]
    if not any(_TYPE_CHECKS[kind](value) for kind in kinds):
        raise MeasurementError(f"{path}: expected {' or '.join(kinds)}")
    if "enum" in schema and value not in schema["enum"]:
        raise MeasurementError(f"{path}: value outside enum")
    if value is None:
        return
    if isinstance(value, dict):
        properties = schema["properties"]
        missing = set(schema["required"]) - value.keys()
        extra = value.keys() - properties.keys()
        if missing or extra:
            raise MeasurementError(f"{path}: missing {sorted(missing)}, unexpected {sorted(extra, key=str)}")
        for key, child in value.items():
            _validate(properties[key], child, f"{path}.{key}")
    elif isinstance(value, list):
        for index, child in enumerate(value):
            _validate(schema["items"], child, f"{path}[{index}]")
    elif isinstance(value, str):
        try:
            value.encode("utf-8")
        except UnicodeEncodeError as exc:
            raise MeasurementError(f"{path}: invalid Unicode scalar value") from exc
        if len(value) < schema.get("minLength", 0):
            raise MeasurementError(f"{path}: string is too short")
        if "pattern" in schema and not re.search(schema["pattern"], value):
            raise MeasurementError(f"{path}: invalid timestamp or day form")
        try:
            if schema.get("format") == "date-time":
                datetime.fromisoformat(value[:-1] + "+00:00")
            elif schema.get("format") == "date":
                date.fromisoformat(value)
        except ValueError as exc:
            raise MeasurementError(f"{path}: invalid calendar timestamp or day") from exc
    elif value < schema.get("minimum", -math.inf) or value > schema.get("maximum", math.inf):
        raise MeasurementError(f"{path}: number outside allowed range")


def relative_target(kind, record):
    machine = record["file_machine"]
    day = record["record_at"][:10] if record["record_at"] is not None else UNDATED_DAY
    return Path(kind, machine, f"{kind}.{machine}.{day}.jsonl")


_WORKLOAD_PHASES = ("test", "typecheck", "lint", "build", "verify")
_NATIVE_OUTCOMES = {
    "build_diagnostics": ("reported_result", ("build",), (True,)),
    "setup_failed": ("execution_failure", ("setup",), (False,)),
    "launch_failed": ("execution_failure", ("launch",), (False,)),
    "drain_incomplete": ("execution_failure", ("drain",), (True, None)),
    "missing_artifact": ("execution_failure", ("artifact",), (True,)),
    "artifact_invalid": ("execution_failure", ("artifact",), (True,)),
    "release_failed": ("execution_failure", ("release",), (True, False, None)),
    "disk_watchdog_stop": ("execution_failure", ("build",), (True, None)),
    "memory_watchdog_stop": ("execution_failure", ("build",), (True, None)),
    "watchdog_stop_failed": ("unknown", ("build",), (True, None)),
}
_QUEUE_OUTCOMES = {
    "queue_admitted": (None, ("queue",), (False,)),
    "queue_expired": ("execution_failure", ("queue",), (False,)),
    "queue_refused": ("execution_failure", ("queue",), (False,)),
    "ticket_lost": ("execution_failure", ("queue",), (False,)),
    "owner_lost": ("execution_failure", ("queue",), (False,)),
    "cancelled": ("execution_failure", ("queue",), (False,)),
    "signal": ("execution_failure", ("queue",), (False,)),
}
_REMOTE_OUTCOMES = {
    "capacity_declined": (None, ("admission",), (False,)),
    "warmup_declined": (None, ("admission",), (False,)),
    "completion_received": (None, ("transport",), (True, False, None)),
    "admission_missing": ("execution_failure", ("admission",), (None,)),
    "setup_failed": ("execution_failure", ("setup",), (False,)),
    "transfer_failed": ("execution_failure", ("transfer",), (False,)),
    "channel_lost": ("execution_failure", ("transport",), (True, False, None)),
    "completion_missing": ("execution_failure", ("transport",), (True, False, None)),
    "receipt_invalid": ("execution_failure", ("transport",), (True, False, None)),
    "deadline": ("execution_failure", ("admission", "transfer", "transport"), (True, False, None)),
    "cancelled": ("execution_failure", ("admission", "transfer", "transport"), (True, False, None)),
}


def _validate_outcome(kind, record):
    row_type = record.get("row_type")
    evidence = record["outcome_evidence"]
    cause, phase = evidence["kind"], evidence["phase"]
    origin, started = record["failure_origin"], record["command_started"]
    rc = record["exit_code"]
    ticket = row_type == "ticket"
    remote = row_type == "remote_observation"
    if remote:
        attempt = record["helper_attempt_id"]
        recorder = record["recording_machine"]
        if (not attempt or not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_.-]{0,180}", attempt)
                or record["record_id"] != f"remote_observation:{recorder}:{attempt}"
                or recorder != record["file_machine"] or record["execution_id"] is not None
                or record["ticket_outcome"] is not None):
            raise MeasurementError(f"{kind}: invalid remote observation identity")

    # A rejected producer disposition preserves the old row fields, including its raw status.
    if cause == "disposition_rejected":
        if (origin, phase, started) == ("unknown", None, None):
            return
        raise MeasurementError(f"{kind}: invalid rejected disposition")

    if ticket:
        allowed = _QUEUE_OUTCOMES
        expected = {"queue_admitted": "admitted", "owner_lost": "abandoned", "cancelled": "cancelled", "signal": "cancelled"}
        status_matches = record["ticket_outcome"] == expected.get(cause, "refused")
        if cause == "queue_admitted":
            status_matches = status_matches and rc in (None, 0)
    elif remote:
        allowed = _REMOTE_OUTCOMES
        status_matches = True
    else:
        if kind == "codex-runs":
            phases = ("launch", "worker", "review", None)
            completed_phases = ("worker", "review", None)
            allowed = {
                "review_verdict": ("reported_result", ("review",), (True,)),
                "provider_failure": ("execution_failure", ("worker",), (True, None)),
                "launch_failed": ("execution_failure", ("launch",), (False,)),
                "deadline": ("execution_failure", ("launch", "worker"), (True, False, None)),
            }
        else:
            phases = ("setup", "launch", "build", "drain", "artifact", "release", None)
            completed_phases = ("build", None)
            allowed = dict(_NATIVE_OUTCOMES)
            if kind == "gate-queue":
                phases += _WORKLOAD_PHASES
                completed_phases = (*_WORKLOAD_PHASES, None)
                allowed.update({
                    f"{step}_diagnostics": ("reported_result", (step,), (True,))
                    for step in ("test", "typecheck", "lint")
                })
                allowed.update(
                    deadline=("execution_failure", _WORKLOAD_PHASES, (True, None)),
                    parent_lost=("execution_failure", phases, (True, False, None)),
                    owner_lost=("execution_failure", phases, (True, False, None)),
                    os_oom=("execution_failure", _WORKLOAD_PHASES, (True, None)),
                )
        allowed.update(
            success=(None, completed_phases, (True,)),
            opaque_exit=("unknown", completed_phases, (True, None)),
            signal=("execution_failure", phases, (True, False, None)),
            cancelled=("execution_failure", phases, (True, False, None)),
        )
        if cause == "review_verdict":
            status_matches = rc == 0 and record["run_kind"] == "review" and record["result"] == "FIX"
        elif cause == "success":
            status_matches = rc == 0
        elif cause == "signal" or (kind == "native-builds" and cause == "missing_artifact"):
            # The native recorder preserves the wrapped command's raw status.
            status_matches = True
        else:
            status_matches = rc != 0 and (origin != "reported_result" or rc is not None)
    rule = allowed.get(cause)
    if (rule is None or origin != rule[0] or phase not in rule[1] or started not in rule[2] or not status_matches
            or cause == "signal" and kind != "codex-runs" and not record["signal"]):
        raise MeasurementError(f"{kind}: inconsistent outcome disposition for {row_type or kind}/{cause}")


def _validate_record(kind, record, branches, partition=None):
    version = record.get("schema_version") if isinstance(record, dict) else None
    if not _integer(version) or version not in branches:
        raise MeasurementError(f"{kind}: unsupported schema_version {version!r}")
    _validate(branches[version], record, kind)
    if version == 2 and kind in FAILURE_ORIGIN_KINDS:
        _validate_outcome(kind, record)
    if (record["record_at"] is None) != (record["time_basis"] == "unknown"):
        raise MeasurementError(f"{kind}: time_basis=unknown requires record_at=null and vice versa")
    excerpt = record.get("error_excerpt")
    if excerpt is not None and len(excerpt.encode("utf-8")) > 512:
        raise MeasurementError(f"{kind}: error_excerpt exceeds 512 UTF-8 bytes")
    progress = record.get("progress")
    if progress is not None:
        # Only a helper attempt's execution row carries samples: one [log bytes, CPU ms] pair per interval of
        # 10 s times a power of two, at most PROGRESS_INTERVALS of them, verify before drain.
        steps, rest = divmod(int(progress["interval_s"]), 10)
        verify, drain = progress["verify_at_s"], progress["drain_at_s"]
        if (record["row_type"] != "execution" or not record["helper_attempt_id"] or rest or steps & (steps - 1)
                or len(progress["deltas"]) > PROGRESS_INTERVALS or any(len(pair) != 2 for pair in progress["deltas"])
                or verify is not None and drain is not None and verify > drain):
            raise MeasurementError(f"{kind}: invalid progress samples")
    if record.get("transport_exit_code") is not None and record["row_type"] != "remote_observation":
        raise MeasurementError(f"{kind}: transport_exit_code belongs to a remote observation")
    if partition is not None and relative_target(kind, record) != Path(partition):
        raise MeasurementError(f"{kind}: file_machine or UTC day does not match partition {partition}")
    return record


def validate_record(kind, record, *, root=None, partition=None):
    """Validate versioned structure and, when supplied, its relative destination."""
    return _validate_record(kind, record, _schemas(measurements_root(root), kind), partition)


FAILURE_ORIGIN_KINDS = {"gate-queue", "codex-runs", "native-builds"}


def add_historical_outcome(kind, record):
    if kind in FAILURE_ORIGIN_KINDS and record["schema_version"] == 1 and "failure_origin" not in record:
        if record.get("row_type") == "ticket":
            success = record["ticket_outcome"] == "admitted"
        else:
            success = record["exit_code"] == 0
        record.update(failure_origin=None if success else "unknown", outcome_evidence=None, command_started=None)
    return record


def _encode_line(record):
    line = (json.dumps(record, ensure_ascii=False, allow_nan=False, separators=(",", ":")) + "\n").encode("utf-8")
    if len(line) > MAX_LINE_BYTES:
        raise MeasurementError(f"Encoded line is {len(line)} bytes; cap is {MAX_LINE_BYTES}")
    return line


def _sync_directory(path):
    fd = os.open(path, os.O_RDONLY | os.O_DIRECTORY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def _state(root):
    state = Path(os.environ.get("MEASUREMENTS_IO_STATE") or Path.home() / ".local/state/measurements-io").resolve()
    if state == root or root in state.parents:
        raise MeasurementError("Measurement state must be outside the measurement repository")
    return state / sha256(os.fsencode(root)).hexdigest()


@contextmanager
def destination_lock(root, relative, *, deadline_ms=0):
    """Lock a relative destination for append, journal replay or stable staging."""
    root = measurements_root(root)
    relative = Path(relative)
    if relative.is_absolute() or ".." in relative.parts:
        raise MeasurementError(f"Invalid relative destination {relative}")
    if type(deadline_ms) is not int or not 0 <= deadline_ms <= 30_000:
        raise MeasurementError("deadline_ms must be an integer in 0..30000")
    lock = _state(root) / "locks" / relative.with_suffix(".jsonl.lock")
    lock.parent.mkdir(parents=True, mode=0o700, exist_ok=True)
    fd = os.open(lock, os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW, 0o600)
    expires = time.monotonic() + deadline_ms / 1000
    try:
        while True:
            try:
                fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
                break
            except BlockingIOError as exc:
                remaining = expires - time.monotonic()
                if remaining <= 0:
                    raise MeasurementError(f"{relative}: measurement append lock busy ({lock})") from exc
                time.sleep(min(0.01, remaining))
        yield
    finally:
        os.close(fd)


def _issue(callback, strict, code, path, line, offset, message):
    diagnostic = dict(code=code, path=str(path), line=line, offset=offset, message=str(message))
    if callback is not None:
        callback(diagnostic)
    elif not strict:
        print(f"{path}:{line or '?'} (byte {offset}): {code}: {message}", file=sys.stderr)
    if strict:
        raise MeasurementError(f"{path}:{line or '?'} (byte {offset}): {code}: {message}")


def _last_lf(fd, end):
    while end:
        start = max(0, end - MAX_LINE_BYTES)
        chunk = os.pread(fd, end - start, start)
        index = chunk.rfind(b"\n")
        if index >= 0:
            return start + index + 1
        end = start
    return 0


def _check_end(fd, size, root, relative, kind, branches, diagnostic):
    """Check the last complete line and preserve any incomplete suffix."""
    end = _last_lf(fd, size)
    if end:
        # Read at most one capped line plus its preceding LF.
        start = max(0, end - MAX_LINE_BYTES - 1)
        window = os.pread(fd, end - start, start)
        previous = window.rfind(b"\n", 0, len(window) - 1)
        line = window[previous + 1:]
        if len(line) > MAX_LINE_BYTES or (previous < 0 and start):
            raise MeasurementError(f"{relative}: last complete row exceeds {MAX_LINE_BYTES} bytes")
        try:
            if b"\r" in line:
                raise MeasurementError("raw carriage return in JSON line")
            _validate_record(kind, decode_json(line), branches, relative)
        except (ValueError, RecursionError) as exc:
            raise MeasurementError(f"{relative} (byte {end - len(line)}): malformed complete row: {exc}") from exc
    if end < size:
        state = _state(root)
        folder = state / "torn" / relative
        folder.mkdir(parents=True, mode=0o700, exist_ok=True)
        with tempfile.NamedTemporaryFile(prefix=f"{end}-", suffix=".bin", dir=folder, delete=False) as copy:
            for offset in range(end, size, MAX_LINE_BYTES):
                copy.write(os.pread(fd, min(size - offset, MAX_LINE_BYTES), offset))
            copy.flush()
            os.fsync(copy.fileno())
        for directory in (folder, *folder.parents):
            _sync_directory(directory)
            if directory == state.parent.parent:
                break
        # Journal owners replay their pinned bytes before calling the plain writer.
        os.ftruncate(fd, end)
        _issue(diagnostic, False, "repaired-tail", relative, None, end, f"saved incomplete suffix to {copy.name}")
    return end


@contextmanager
def _destination_directory(root, relative, *, durable):
    root.mkdir(exist_ok=True)
    flags = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
    directories = [os.open(root, flags)]
    try:
        for part in relative.parent.parts:
            try:
                os.mkdir(part, dir_fd=directories[-1])
            except FileExistsError:
                pass
            directories.append(os.open(part, flags, dir_fd=directories[-1]))
        yield directories[-1]
        if durable:
            for fd in reversed(directories):
                os.fsync(fd)
            _sync_directory(root.parent)
    finally:
        for fd in reversed(directories):
            os.close(fd)


def append_record(kind, record, *, root=None, deadline_ms=0, durable=False, diagnostic=None):
    """Append one record with a single O_APPEND write and return its byte target."""
    root = measurements_root(root)
    branches = _schemas(root, kind)
    _validate_record(kind, record, branches)
    relative = relative_target(kind, record)
    line = _encode_line(record)
    with destination_lock(root, relative, deadline_ms=deadline_ms):
        with _destination_directory(root, relative, durable=durable) as directory:
            flags = os.O_RDWR | os.O_CREAT | os.O_APPEND | os.O_NOFOLLOW | os.O_NONBLOCK
            fd = os.open(relative.name, flags, 0o644, dir_fd=directory)
            try:
                info = os.fstat(fd)
                if not stat.S_ISREG(info.st_mode):
                    raise MeasurementError(f"{relative}: expected a regular file")
                offset = _check_end(fd, info.st_size, root, relative, kind, branches, diagnostic)
                count = os.write(fd, line)
                if count != len(line):
                    raise MeasurementError(
                        f"{relative} (byte {offset}): short write {count}/{len(line)}; retry after tail recovery"
                    )
                if durable:
                    os.fsync(fd)
            finally:
                os.close(fd)
    return dict(path=str(relative), offset=offset, bytes=len(line), durable=durable)


MARKER_KEYS = {"mode", "writer_generation", "switched_at", "legacy"}
LEGACY_SEAL_KEYS = {"path", "bytes", "sha256"}


def marker_path(root, kind, file_machine):
    """The recorder's switch marker, outside the repository (contract §5.2 step 2)."""
    return _state(measurements_root(root)) / "markers" / _name(kind) / f"{_name(file_machine)}.json"


def _check_marker(marker):
    if not isinstance(marker, dict) or marker.keys() != MARKER_KEYS:
        raise MeasurementError(f"Marker keys must be exactly {sorted(MARKER_KEYS)}")
    if marker["mode"] not in ("tsv", "jsonl"):
        raise MeasurementError(f"Invalid marker mode {marker['mode']!r}")
    generation = marker["writer_generation"]
    if type(generation) is not int or generation < 1:
        raise MeasurementError("writer_generation must be a positive integer")
    switched_at = marker["switched_at"]
    if isinstance(switched_at, str):
        # fromisoformat on Python 3.9 accepts only three or six fractional digits.
        switched_at = re.sub(r"\.([0-9]{1,6})(?=Z|[+-])", lambda match: "." + match[1].ljust(6, "0"), switched_at)
    _bound(switched_at)
    seal = marker["legacy"]
    if seal is not None and (not isinstance(seal, dict) or seal.keys() != LEGACY_SEAL_KEYS
                             or not isinstance(seal["path"], str) or type(seal["bytes"]) is not int
                             or seal["bytes"] < 0 or not re.fullmatch(r"[0-9a-f]{64}", str(seal["sha256"]))):
        raise MeasurementError("legacy must be null or {path, bytes, sha256}")
    return marker


def writer_mode(kind, file_machine, *, root=None):
    """Read the switch marker. Absent means TSV during rollout; a present marker that is unreadable or invalid is an
    error, so a writer never guesses its format."""
    path = marker_path(root, kind, file_machine)
    try:
        fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    except FileNotFoundError:
        return dict(mode="tsv", writer_generation=None, switched_at=None, legacy=None)
    except OSError as exc:
        raise MeasurementError(f"Cannot read marker {path}: {exc}") from exc
    with os.fdopen(fd, "rb") as stream:
        if not stat.S_ISREG(os.fstat(stream.fileno()).st_mode):
            raise MeasurementError(f"Marker {path} is not a regular file")
        return _check_marker(decode_json(stream.read()))


def set_writer_mode(kind, file_machine, marker, *, root=None):
    """Operator step of the switch: replace the marker atomically (rename, then directory fsync)."""
    path = marker_path(root, kind, file_machine)
    data = (json.dumps(_check_marker(marker), sort_keys=True, separators=(",", ":")) + "\n").encode("utf-8")
    path.parent.mkdir(parents=True, mode=0o700, exist_ok=True)
    with tempfile.NamedTemporaryFile(dir=path.parent, prefix=".marker-", delete=False) as temporary:
        temporary.write(data)
        temporary.flush()
        os.fsync(temporary.fileno())
    os.replace(temporary.name, path)
    _sync_directory(path.parent)
    return path


def utc_text(value):
    return value.astimezone(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def _bound(value):
    if value is None:
        return None
    try:
        if isinstance(value, str):
            if not re.fullmatch(
                r"[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(?:\.[0-9]{1,6})?(?:Z|[+-][0-9]{2}:[0-9]{2})", value
            ):
                raise ValueError
            value = datetime.fromisoformat(value.removesuffix("Z") + ("+00:00" if value.endswith("Z") else ""))
        if value.utcoffset() is None:
            raise ValueError
        return value.astimezone(timezone.utc)
    except (AttributeError, ValueError, OverflowError) as exc:
        raise MeasurementError("Read bounds require a real timestamp with a UTC offset") from exc


def _jsonl_rows(root, kind, path, branches, strict, diagnostic):
    relative = path.relative_to(root)
    with path.open("rb") as stream:
        offset = 0
        line_number = 0
        while raw := stream.readline(MAX_LINE_BYTES + 1):
            line_number += 1
            size = len(raw)
            complete = raw.endswith(b"\n")
            if size > MAX_LINE_BYTES:
                while not complete and (part := stream.readline(MAX_LINE_BYTES + 1)):
                    size += len(part)
                    complete = part.endswith(b"\n")
            if not complete:
                _issue(diagnostic, strict, "torn-tail", relative, line_number, offset, "missing final LF")
                return
            try:
                if size > MAX_LINE_BYTES:
                    raise MeasurementError(f"line exceeds {MAX_LINE_BYTES} bytes")
                if b"\r" in raw:
                    raise MeasurementError("raw carriage return in JSON line")
                record = _validate_record(kind, decode_json(raw), branches, relative)
            except (ValueError, RecursionError) as exc:
                _issue(diagnostic, strict, "invalid-row", relative, line_number, offset, exc)
            else:
                yield Row(record, dict(path=str(relative), line=line_number, offset=offset, format="jsonl"))
            offset += size


def _partition_paths(root, kind, machine, lower, upper, include_undated, strict, diagnostic):
    folder = root / kind / machine
    if folder.is_symlink():
        _issue(diagnostic, strict, "invalid-partition", folder.relative_to(root), None, 0, "symlink")
        return
    prefix = f"{kind}.{machine}."
    for path in sorted(folder.glob("*.jsonl")):
        day = path.name[len(prefix):-6]
        try:
            if not path.name.startswith(prefix) or not re.fullmatch(r"[0-9]{4}-[0-9]{2}-[0-9]{2}", day):
                raise ValueError("invalid partition filename")
            calendar_day = date.fromisoformat(day)
            if path.is_symlink() or not path.is_file():
                raise ValueError("expected a regular file")
        except ValueError as exc:
            _issue(diagnostic, strict, "invalid-partition", path.relative_to(root), None, 0, exc)
            continue
        if day == UNDATED_DAY and include_undated:
            yield path
            continue
        if lower is not None and (lower == upper or calendar_day < lower.date()):
            continue
        if upper is not None and (calendar_day > upper.date() or
                                  calendar_day == upper.date() and upper.time() == datetime.min.time()):
            continue
        yield path


def read_kind(kind, *, root=None, from_=None, to=None, file_machines=None,
              include_undated=False, strict=False, diagnostic=None):
    """Yield the dual-read union with source metadata on each Row.source."""
    yield from _read_kind(kind, root, from_, to, file_machines, include_undated, strict, diagnostic)


def _read_kind(kind, root, from_, to, file_machines, include_undated, strict, diagnostic, encoded=False):
    from measurements_legacy import _read_legacy

    root = measurements_root(root)
    branches = _schemas(root, kind)
    schema = next(iter(branches.values()))
    machines = schema["properties"]["file_machine"]["enum"]
    if file_machines is not None:
        file_machines = set(file_machines)
        if file_machines - set(machines):
            raise MeasurementError(f"Unregistered file machines: {sorted(file_machines - set(machines))}")
    machines = sorted(set(machines) if file_machines is None else file_machines)
    lower, upper = _bound(from_), _bound(to)
    if lower is not None and upper is not None and lower > upper:
        raise MeasurementError("Read lower bound exceeds upper bound")
    if (root / kind).is_symlink():
        _issue(diagnostic, strict, "invalid-partition", kind, None, 0, "symlink")
        return

    def in_range(row):
        if row["record_at"] is None:
            return include_undated
        if lower is None and upper is None:
            return True
        value = datetime.fromisoformat(row["record_at"][:-1] + "+00:00")
        return (lower is None or lower <= value) and (upper is None or value < upper)

    pending = {}
    for machine in machines:
        for path in _partition_paths(root, kind, machine, lower, upper, include_undated, strict, diagnostic):
            for row in _jsonl_rows(root, kind, path, branches, strict, diagnostic):
                identity = row["record_id"]
                if identity not in pending:
                    pending[identity] = row
                elif pending[identity] != row:
                    source = row.source
                    _issue(diagnostic, True, "conflicting-id", source["path"], source["line"], source["offset"],
                           f"different content for {identity!r}")
    for machine in machines:
        path = root / kind / f"{machine}.tsv"
        if path.is_symlink():
            _issue(diagnostic, strict, "invalid-legacy-source", path.relative_to(root), None, 0, "symlink")
        elif path.is_file():
            # A JSONL row with the same ID may move into the range from an older TSV timestamp.
            scan_all = bool(pending)
            for legacy in _read_legacy(kind, path, root, branches, strict, diagnostic,
                                       None if scan_all else lower, None if scan_all else upper,
                                       scan_all or include_undated, encoded=encoded and not scan_all):
                if isinstance(legacy, bytes):
                    yield legacy
                    continue
                row = pending.pop(legacy["record_id"], legacy)
                if in_range(row):
                    yield add_historical_outcome(kind, row)
    yield from (add_historical_outcome(kind, row) for row in pending.values() if in_range(row))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="command", required=True)
    for name in ("append", "append-batch", "validate", "read", "marker-get"):
        command = commands.add_parser(name)
        command.add_argument("--root")
        command.add_argument("--kind", required=True)
        if name == "marker-get":
            command.add_argument("--file-machine", required=True)
        command.add_argument("--diagnostics-json", action="store_true")
        if name.startswith("append"):
            command.add_argument("--deadline-ms", type=int, default=0)
            command.add_argument("--durable", action="store_true")
        if name == "validate":
            command.add_argument("--partition")
        if name == "read":
            command.add_argument("--from", dest="from_")
            command.add_argument("--to")
            machines = command.add_mutually_exclusive_group()
            machines.add_argument("--machine", action="append")
            machines.add_argument("--no-machines", action="store_true")
            command.add_argument("--include-undated", action="store_true")
            command.add_argument("--strict", action="store_true")
            command.add_argument("--with-source", action="store_true")
    args = parser.parse_args()
    # Make the subprocess protocol independent of the caller's locale.
    sys.stdout.reconfigure(encoding="utf-8")
    sys.stderr.reconfigure(encoding="utf-8")

    def json_diagnostic(issue):
        print(json.dumps(issue), file=sys.stderr)

    diagnostic = json_diagnostic if args.diagnostics_json else None
    try:
        if args.command == "marker-get":
            print(json.dumps(writer_mode(args.kind, args.file_machine, root=args.root), sort_keys=True))
            return 0
        if args.command == "read":
            rows = _read_kind(args.kind, args.root, args.from_, args.to, [] if args.no_machines else args.machine,
                              args.include_undated, args.strict, diagnostic, encoded=args.with_source)
            for row in rows:
                if args.with_source:
                    line = row if isinstance(row, bytes) else json.dumps(
                        dict(record=row, source=row.source), ensure_ascii=False).encode("utf-8") + b"\n"
                    sys.stdout.buffer.write(line)
                else:
                    print(json.dumps(row, ensure_ascii=False))
        else:
            record = decode_json(sys.stdin.buffer.read())
            if args.command == "validate":
                validate_record(args.kind, record, root=args.root, partition=args.partition)
            else:
                if args.command == "append-batch" and not isinstance(record, list):
                    raise MeasurementError("append-batch expects an array of records")
                records = record if args.command == "append-batch" else [record]
                for item in records:
                    result = append_record(args.kind, item, root=args.root, deadline_ms=args.deadline_ms,
                                           durable=args.durable, diagnostic=diagnostic)
                    print(json.dumps(result), flush=True)
    except (OSError, ValueError, RecursionError) as exc:
        print(f"measurements: {exc}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.modules["measurements_io"] = sys.modules[__name__]
    sys.exit(main())
