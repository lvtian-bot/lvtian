#!/usr/bin/env python3
"""Incrementally sync WeCom CalDAV into the parent-managed Google Calendar."""
import argparse
import fcntl
import hashlib
import html
import json
import os
import re
import stat
import sys
import tempfile
import time
import xml.etree.ElementTree as ET
from contextlib import ExitStack, contextmanager
from datetime import date, datetime, timedelta
from pathlib import Path
from urllib.parse import unquote
from zoneinfo import ZoneInfo

import requests
from dateutil.rrule import rrulestr
from icalendar import Calendar as iCal
from requests.auth import HTTPBasicAuth

DRY_RUN = True
AUTO_DELETE_CAP = 5
MAX_RECURRENCE_OCCURRENCES = 4000
MAX_CHANGED_HREFS = 30
ACQUIRE_BUDGET_SECONDS = 75

HIDDEN = Path.home() / ".local/state/lvtian/wecom-gcal"
CALDAV_ORIGIN = "https://caldav.wecom.work"
TZ = ZoneInfo("Asia/Shanghai")
TODAY = datetime.now(TZ).date()
WIN_START = TODAY - timedelta(days=4)
WIN_END = TODAY + timedelta(days=730)
SYNCED = os.path.join(HIDDEN, "wecom-synced-hrefs.json")
LEGACY_PENDING = os.path.join(HIDDEN, "wecom-pending-review.json")
STATE_VERSION = 1

sess = requests.Session()
sess.trust_env = False  # CalDAV credentials only go to the fixed HTTPS origin.


@contextmanager
def open_local(path, flags=os.O_RDONLY, private=False):
    fd = os.open(path, flags | os.O_NOFOLLOW | os.O_NONBLOCK, 0o600)
    try:
        info = os.fstat(fd)
        mode = stat.S_IMODE(info.st_mode)
        if (not stat.S_ISREG(info.st_mode) or info.st_uid != os.geteuid()
                or mode & 0o022 or (private and mode != 0o600)):
            raise ValueError("unsafe local file")
        with os.fdopen(fd, "a" if flags & os.O_WRONLY else "r",
                       encoding="utf-8", closefd=False) as file:
            yield file
    finally:
        os.close(fd)


def load_settings(check_google=False):
    with open_local(HIDDEN / "settings.json") as f:
        settings = json.load(f, object_pairs_hook=unique_object)
    account = settings["google_account"]
    if not isinstance(account, str) or len(account) > 254 or not re.fullmatch(
            r"[A-Za-z0-9_+%'-]+(?:\.[A-Za-z0-9_+%'-]+)*"
            r"@(?:[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?\.)+[A-Za-z0-9]+", account):
        raise ValueError("invalid Google account binding")
    if check_google:
        return None, account
    path = settings["wecom_calendar_path"]
    if not isinstance(path, str) or not re.fullmatch(r"/calendar/[0-9]+/", path):
        raise ValueError("invalid WeCom calendar path")
    return path, account


def load_caldav_auth():
    with open_local(HIDDEN / "wecom-caldav-cred.json", private=True) as f:
        creds = json.load(f)
    username, password = creds["username"], creds["password"]
    if not all(isinstance(value, str) and value for value in (username, password)):
        raise ValueError("invalid CalDAV credentials")
    return HTTPBasicAuth(username, password)


def log(msg):
    print(msg, file=sys.stderr, flush=True)


def is_calendar_href(href):
    if not isinstance(href, str) or not href.startswith(CALENDAR_PATH):
        return False
    basename = href[len(CALENDAR_PATH):]
    decoded = unquote(basename)
    return (basename.endswith(".ics") and not re.search(r"[/\\\\%\x00-\x20\x7f?#]", decoded)
            and not re.search(r"%(?![a-fA-F0-9]{2})|\s", basename))


def dav_listing(data):
    """Accept a complete, well-formed DAV multistatus, not a partial regex match."""
    dav = "{DAV:}"
    root = ET.fromstring(data)
    if root.tag != dav + "multistatus":
        raise ValueError("invalid CalDAV listing")
    out = {}
    for response in root.findall(dav + "response"):
        href_nodes = response.findall(dav + "href")
        if len(href_nodes) != 1 or not href_nodes[0].text:
            raise ValueError("invalid CalDAV href")
        href = href_nodes[0].text
        # The collection itself is not an event.
        if href == CALENDAR_PATH:
            continue
        if not is_calendar_href(href) or href in out or response.find(dav + "status") is not None:
            raise ValueError("invalid CalDAV member")
        etags = []
        for props in response.findall(dav + "propstat"):
            if re.fullmatch(r"HTTP/\d+(?:\.\d+)? 200(?: .*)?", props.findtext(dav + "status", "")):
                etags.extend(props.findall(f"{dav}prop/{dav}getetag"))
        if len(etags) != 1 or not (etag := (etags[0].text or "").strip()):
            raise ValueError("missing CalDAV member etag")
        out[href] = etag
    if not out:
        raise ValueError("empty CalDAV listing")
    return out


def propfind_etags():
    body = b'''<?xml version="1.0" encoding="utf-8"?>
<d:propfind xmlns:d="DAV:"><d:prop><d:getetag/></d:prop></d:propfind>'''
    for attempt in range(3):
        try:
            with sess.request("PROPFIND", CALDAV_ORIGIN + CALENDAR_PATH, data=body,
                              headers={"Depth": "1"}, timeout=90, allow_redirects=False) as r:
                if r.status_code != 207:
                    raise ValueError("invalid CalDAV listing status")
                return dav_listing(r.content)
        except (requests.RequestException, ET.ParseError, ValueError):
            if attempt < 2:
                log("CalDAV listing retry")
                time.sleep(10 * (attempt + 1))
    raise ValueError("CalDAV listing failed")


def get_ics(href):
    if not is_calendar_href(href):
        raise ValueError("invalid CalDAV href")
    for attempt in range(3):
        try:
            with sess.get(CALDAV_ORIGIN + href, timeout=60, allow_redirects=False) as r:
                if r.status_code != 200:
                    raise ValueError("invalid CalDAV event status")
                return r.content
        except (requests.RequestException, ValueError):
            if attempt < 2:
                time.sleep(5 * (attempt + 1))
    raise ValueError("CalDAV event download failed")

def to_iso(v):
    if v is None:
        return None
    if isinstance(v, (datetime, date)):
        return v.isoformat()
    return str(v)

def parse_ics(href, data):
    """Split VEVENTs into (base, overrides); base has no RECURRENCE-ID."""
    base, over = [], []
    ical = iCal.from_ical(data)
    for comp in ical.walk():
        if comp.name != "VEVENT":
            continue
        ds = comp.get("dtstart").dt if comp.get("dtstart") else None
        end = comp.get("dtend").dt if comp.get("dtend") else None
        if any(name.upper() == "DURATION" for name, _ in comp.errors):
            raise ValueError("invalid VEVENT duration")
        if (duration_prop := comp.get("duration")) is not None:
            if end is not None or not isinstance(ds, date):
                raise ValueError("VEVENT duration requires DTSTART and excludes DTEND")
            duration = getattr(duration_prop, "dt", None)
            if (not isinstance(duration, timedelta) or duration <= timedelta(0)
                    or (not isinstance(ds, datetime) and (duration.seconds or duration.microseconds))):
                raise ValueError("invalid VEVENT duration")
            end = ds + duration
        ev = {
            "uid": str(comp.get("uid", "")), "href": href,
            "summary": str(comp.get("summary", "")),
            "dtstart": to_iso(ds),
            "dtend": to_iso(end),
            "all_day": not isinstance(ds, datetime),
            "rrule": comp.get("rrule").to_ical().decode() if comp.get("rrule") else None,
            "recurrence_id": to_iso(comp.get("recurrence-id").dt) if comp.get("recurrence-id") else None,
            "has_recurrence_dates": "EXDATE" in comp or "RDATE" in comp,
            "description": str(comp.get("description", ""))[:500],
            "status": str(comp.get("status", "")),
            "location": str(comp.get("location", ""))[:200],
        }
        (over if ev["recurrence_id"] else base).append(ev)
    return base, over

class GoogleUpdateError(RuntimeError):
    """Abort the job on an unconfirmed Google operation; safe messages only."""


class GoogleOwnershipError(GoogleUpdateError):
    """The parent could not prove that this one href owns the Google event."""


class GoogleEventAbsent(GoogleUpdateError):
    """The parent confirmed the managed-read target does not exist."""


class ReusedGoogleEvent(Exception):
    """Prior creation is known by key but not confirmed to match the current source."""

    def __init__(self, row):
        super().__init__("prior Google insertion needs review")
        self.row = row


OWNERSHIP_REVIEW = "google-ownership-unconfirmed"
NEW_EXCEPTION_REVIEW = "new-recurrence-exception"
REUSED_INSERT_REVIEW = "unconfirmed-prior-insert"
INSERT_REVIEWS = {NEW_EXCEPTION_REVIEW, REUSED_INSERT_REVIEW}
MAX_REQUEST = 32 * 1024
MAX_RESPONSE = 8 * 1024 * 1024


def unique_object(pairs):
    result = dict(pairs)
    if len(result) != len(pairs):
        raise ValueError("duplicate JSON field")
    return result


def reject_json_constant(_):
    raise ValueError("nonstandard JSON")


class GooglePipe:
    def __init__(self, incoming, outgoing):
        self.incoming = incoming
        self.outgoing = outgoing
        self.request_id = 0

    def call(self, op, args):
        self.request_id += 1
        try:
            request = json.dumps({"id": self.request_id, "op": op, "args": args},
                                 ensure_ascii=True, allow_nan=False).encode("ascii") + b"\n"
            if len(request) > MAX_REQUEST:
                raise ValueError("oversized request")
            self.outgoing.write(request)
            self.outgoing.flush()
            frame = self.incoming.readline(MAX_RESPONSE + 1)
            if len(frame) > MAX_RESPONSE or not frame.endswith(b"\n"):
                raise ValueError("missing or oversized response")
            response = json.loads(frame.decode("utf-8"), object_pairs_hook=unique_object,
                                  parse_constant=reject_json_constant)
        except (OSError, ValueError, RecursionError):
            raise GoogleUpdateError(f"{op}: invalid or interrupted pipe message") from None
        if (not isinstance(response, dict) or type(response.get("id")) is not int
                or response["id"] != self.request_id):
            raise GoogleUpdateError(f"{op}: response ID mismatch")
        if set(response) == {"id", "error"}:
            code = response["error"]
            if op in ("getManaged", "patch", "delete") and code in (
                    "calendar_sync_not_managed", "calendar_sync_owner_mismatch"):
                raise GoogleOwnershipError(f"{op}: Google ownership was not confirmed")
            if op == "getManaged" and code == "calendar_sync_not_found":
                raise GoogleEventAbsent("getManaged: Google event was not found")
            raise GoogleUpdateError(f"{op}: parent refused or could not confirm request")
        if set(response) != {"id", "data"} or not isinstance(response["data"], dict):
            raise GoogleUpdateError(f"{op}: invalid response envelope")
        return response["data"]


def pipe_file(fd, mode):
    file_mode = os.fstat(fd).st_mode
    access = fcntl.fcntl(fd, fcntl.F_GETFL) & os.O_ACCMODE
    if (not (stat.S_ISFIFO(file_mode) or stat.S_ISSOCK(file_mode))
            or access == (os.O_WRONLY if mode == "rb" else os.O_RDONLY)):
        raise ValueError("invalid parent pipe")
    return os.fdopen(fd, mode, closefd=False)


def event_id_is_valid(event_id):
    return isinstance(event_id, str) and re.fullmatch(r"[a-zA-Z0-9_-]{1,1024}", event_id) is not None


def is_sync_key(key):
    return isinstance(key, str) and re.fullmatch(r"[0-9a-f]{64}", key) is not None


def managed_args(row):
    return {"eventId": row["id"], "expectedSyncKey": row["syncKey"]}


def listed_events(payload):
    rows = payload.get("events")
    if payload.get("complete") is not True or not isinstance(rows, list):
        raise GoogleUpdateError("incomplete Google event listing")
    ids = set()
    for row in rows:
        if (not isinstance(row, dict) or not event_id_is_valid(row.get("id"))
                or row["id"] in ids):
            raise GoogleUpdateError("invalid Google event listing")
        ids.add(row["id"])
    return rows


def norm_title(t):
    t = (t or "").replace("（", "(").replace("）", ")").strip()
    return t[:-1] if t.endswith("会") else t

def migrate_state(raw):
    """Legacy {href: etag} -> {href: {"etag": etag, "gcal": []}}."""
    out = {}
    for href, val in raw.items():
        if isinstance(val, dict):
            val.setdefault("etag", "")
            val.setdefault("gcal", [])
            out[href] = val
        else:
            out[href] = {"etag": val, "gcal": []}
    return out

def in_window(rec):
    return WIN_START.isoformat() <= (rec.get("date") or "") <= WIN_END.isoformat()


def atomic_json(path, data):
    tmp = None
    try:
        with tempfile.NamedTemporaryFile(mode="w", dir=HIDDEN, prefix=".wecom-sync-",
                                         delete=False, encoding="utf-8") as f:
            tmp = f.name
            json.dump(data, f, ensure_ascii=False, allow_nan=False, indent=1)
            f.flush()
            os.fsync(f.fileno())
        os.replace(tmp, path)
        tmp = None
        directory = os.open(HIDDEN, os.O_DIRECTORY | os.O_RDONLY)
        try:
            os.fsync(directory)
        finally:
            os.close(directory)
    finally:
        if tmp is not None:
            os.unlink(tmp)


def gcal_body(ev, start_iso=None, end_iso=None, as_rule=False):
    """Build a Google event body from a parsed WeCom event.

    Shared by insert and patch so an edit writes exactly what a fresh
    insert would write (same summary/description/location/times/rule).
    Returns (body, date_str)."""
    body = {"summary": ev["summary"] or "(无标题)",
            "description": "从企业微信日历同步" + (f"\n{ev['description']}" if ev["description"] else "")}
    if ev["location"]:
        body["location"] = ev["location"]
    if ev["all_day"]:
        s = (start_iso or ev["dtstart"])[:10]
        e = (end_iso or ev["dtend"] or "")[:10]
        sd = date.fromisoformat(s)
        if e:
            ed = date.fromisoformat(e)
            # WeCom DTEND and Google end.date both use an exclusive end.
            if (ed - sd).days >= 1:
                end_excl = e
            else:
                end_excl = (sd + timedelta(days=1)).isoformat()
        else:
            end_excl = (sd + timedelta(days=1)).isoformat()
        body["start"] = {"date": s}
        body["end"] = {"date": end_excl}
        datestr = s
    else:
        body["start"] = source_time(start_iso or ev["dtstart"])
        body["end"] = source_time(end_iso or ev["dtend"] or ev["dtstart"])
        datestr = (start_iso or ev["dtstart"])[:10]
    if as_rule and ev["rrule"]:
        body["recurrence"] = ["RRULE:" + ev["rrule"]]
    return body, datestr

def source_datetime(value):
    time_value = datetime.fromisoformat(value)
    return time_value if time_value.tzinfo else time_value.replace(tzinfo=TZ)


def source_time(value):
    return {"dateTime": source_datetime(value).isoformat(), "timeZone": "Asia/Shanghai"}


def sync_key(ev, datestr, as_rule):
    # Keep the exact legacy serialization; this also recovers partially completed jobs.
    return hashlib.sha256(json.dumps([ev["href"], ev["uid"], ev["recurrence_id"],
                                     datestr, as_rule]).encode()).hexdigest()


def prior_insert_needs_review(event_id, datestr, key, as_rule=False):
    row = {"id": event_id, "date": datestr, "syncKey": key}
    if as_rule:
        row["recurring"] = True
    raise ReusedGoogleEvent(row)


def gcal_insert(ev, start_iso=None, end_iso=None, as_rule=False):
    body, datestr = gcal_body(ev, start_iso, end_iso, as_rule)
    key = sync_key(ev, datestr, as_rule)
    if DRY_RUN:
        return None, datestr, key
    if prior_id := find_insert(key):
        prior_insert_needs_review(prior_id, datestr, key, as_rule)
    payload = google.call("insert", {"syncKey": key, "event": body})
    inserted = confirmed_event(payload)
    if payload.get("reused") is True:
        prior_insert_needs_review(inserted["id"], datestr, key, as_rule)
    if payload.get("reused") is not False:
        raise GoogleUpdateError("Google insertion did not confirm whether the event was newly created")
    return inserted["id"], datestr, key


def find_insert(key):
    matches = listed_events(google.call("findBySyncKey", {"key": key}))
    if len(matches) > 1:
        raise GoogleUpdateError("ambiguous prior WeCom insertion")
    return matches[0]["id"] if matches else None


def confirmed_event(payload):
    event = payload.get("event")
    if not isinstance(event, dict) or not event_id_is_valid(event.get("id")):
        raise GoogleUpdateError("missing Google event ID")
    return event


def read_time(part):
    if isinstance(part, dict):
        fields = [field for field in ("date", "dateTime") if part.get(field) is not None]
        if len(fields) == 1 and isinstance(value := part[fields[0]], str):
            try:
                if fields[0] == "date" and re.fullmatch(r"[0-9]{4}-[0-9]{2}-[0-9]{2}", value):
                    return date.fromisoformat(value)
                if fields[0] == "dateTime" and re.fullmatch(
                        r"[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}"
                        r"(?:\.[0-9]+)?(?:Z|[+-][0-9]{2}:[0-9]{2})", value):
                    return datetime.fromisoformat(value)
            except ValueError:
                pass
    raise GoogleUpdateError("invalid or ambiguous Google date information")


def google_event_readback(payload, event_id):
    event = confirmed_event(payload)
    if event["id"] != event_id or event.get("recurringEventId") is not None:
        raise GoogleUpdateError("unexpected Google event identity")
    start, end = read_time(event.get("start")), read_time(event.get("end"))
    if type(start) is not type(end):
        raise GoogleUpdateError("inconsistent Google start/end date types")
    recurrence = event.get("recurrence", [])
    if not isinstance(recurrence, list) or not all(isinstance(r, str) and r for r in recurrence):
        raise GoogleUpdateError("invalid Google recurrence information")
    return recurrence, start, end


def outside_mapped_window(rec, base, overrides):
    rows = rec["gcal"]
    if any(in_window(row) or row.get("recurring") for row in rows):
        return False
    return not (len(rows) == len(base) == 1 and not overrides and not base[0]["rrule"]
                and in_window({"date": (base[0]["dtstart"] or "")[:10]}))


def sync_edit_to_google(rec, base, overrides, checkpoint_owner=None):
    """Update one known copy by ID, including moves to another date.

    Return False when recurrence changes cannot be reconciled safely in place.
    Never turn an edit into an unguarded insert or delete.
    """
    rows = rec["gcal"]
    if len(rows) != 1 or len(base) != 1 or overrides or base[0].get("has_recurrence_dates"):
        return False
    row, ev = rows[0], base[0]
    series = bool(row.get("recurring"))
    if not row.get("id") or series != bool(ev["rrule"]):
        return False
    body, datestr = gcal_body(ev, as_rule=series)
    old_in_window = in_window(row)
    new_in_window = in_window({"date": datestr})
    # A one-off may move into or out of the window by the same mapped ID.
    # For a series, both anchors must remain in range as before.
    if (series and not (old_in_window and new_in_window)) or not (old_in_window or new_in_window):
        return False
    expected = body.pop("recurrence", [])
    if not DRY_RUN or series:
        # A legacy key can be reconstructed only for this single unambiguous source event.
        # Use the pre-edit date, not the new date. Once verified, the key never changes.
        if "syncKey" in row:
            identity = managed_args(row)
        else:
            identity = {"eventId": row["id"], "expectedSyncKey": sync_key(ev, row["date"], series)}
        payload = google.call("getManaged", identity)
        recurrence, _, _ = google_event_readback(payload, row["id"])
        if not DRY_RUN and "syncKey" not in row:
            row["syncKey"] = identity["expectedSyncKey"]
            if checkpoint_owner is not None:
                checkpoint_owner()
        # Changing recurrence may implicitly remove instances, bypassing the deletion cap.
        if recurrence != expected:
            return False
    if not DRY_RUN:
        body.setdefault("location", "")
        payload = google.call("patch", {**identity, "event": body, "expectedRecurrence": expected})
        recurrence, start, end = google_event_readback(payload, row["id"])
        if recurrence != expected or (start, end) != (read_time(body["start"]), read_time(body["end"])):
            raise GoogleUpdateError("Google patch did not confirm the requested times and recurrence")
    row.update(title=ev["summary"], date=datestr)
    return True


def load_current_state():
    # Missing state must never silently turn into a historical resync.
    with open_local(SYNCED) as f:
        raw = json.load(f, object_pairs_hook=unique_object)
    if not isinstance(raw, dict) or not raw:
        raise ValueError("incremental state missing or empty")
    pending = {}
    scan_after = None
    if "version" in raw:
        if (type(raw["version"]) is not int or raw["version"] != STATE_VERSION
                or not isinstance(raw.get("events"), dict) or not raw["events"]
                or not isinstance(raw.get("pending"), dict)):
            raise ValueError("invalid incremental state")
        scan_after = raw.get("scanAfter")
        if scan_after is not None and not is_calendar_href(scan_after):
            raise ValueError("invalid incremental scan cursor")
        pending, raw = raw["pending"], raw["events"]
    else:
        # Import the old review queue only while upgrading the old flat state.
        try:
            with open_local(LEGACY_PENDING) as f:
                rows = json.load(f, object_pairs_hook=unique_object)
        except FileNotFoundError:
            rows = []
        if not isinstance(rows, list):
            raise ValueError("invalid legacy review queue")
        for row in rows:
            if not isinstance(row, dict) or not is_calendar_href(row.get("href")) or row["href"] in pending:
                raise ValueError("invalid legacy review item")
            pending[row["href"]] = row
    state = migrate_state(raw)
    ids, keys = set(), set()
    for href, rec in state.items():
        if not is_calendar_href(href) or not isinstance(rec["etag"], str) or not isinstance(rec["gcal"], list):
            raise ValueError("invalid incremental state entry")
        for row in rec["gcal"]:
            if (not isinstance(row, dict) or not event_id_is_valid(row.get("id"))
                    or row["id"] in ids or type(row.get("recurring", False)) is not bool
                    or not isinstance(row.get("date"), str)
                    or not re.fullmatch(r"[0-9]{4}-[0-9]{2}-[0-9]{2}", row["date"])):
                raise ValueError("invalid tracked event")
            date.fromisoformat(row["date"])
            ids.add(row["id"])
            if "syncKey" in row:
                key = row["syncKey"]
                if not is_sync_key(key) or key in keys:
                    raise ValueError("invalid tracked event sync key")
                keys.add(key)
    for href, row in pending.items():
        if not is_calendar_href(href) or not isinstance(row, dict) or row.get("href") != href:
            raise ValueError("invalid review entry")
    return state, pending, scan_after


def save_current_state(state, pending, scan_after=None):
    payload = {"version": STATE_VERSION, "events": state, "pending": pending}
    if scan_after is not None:
        payload["scanAfter"] = scan_after
    atomic_json(SYNCED, payload)


def sync_delta(report):
    state, pending, scan_after = load_current_state()
    report["pending"] = len(pending)
    sess.auth = load_caldav_auth()
    etags = propfind_etags()
    if 5 * len(etags) < 4 * len(state):
        raise ValueError("unhealthy CalDAV listing; no writes")

    pending_before = pending.copy()
    persisted_scan_after = scan_after

    def checkpoint():
        nonlocal persisted_scan_after
        if not DRY_RUN:
            save_current_state(state, pending, scan_after)
            persisted_scan_after = scan_after

    def mark_ownership_review(href, save=False):
        if pending.get(href, {}).get("reason") != OWNERSHIP_REVIEW:
            pending[href] = {"href": href, "reason": OWNERSHIP_REVIEW, "at": TODAY.isoformat()}
            report["pending"] = len(pending)
            if save:
                checkpoint()

    staged = {}
    candidates = {href: "vanished" for href in state if href not in etags}
    changed = []
    for href, etag in sorted(etags.items()):
        if pending.get(href, {}).get("reason") in INSERT_REVIEWS:
            continue  # Do not resume automatically after a partial/ambiguous import.
        rec = state.get(href)
        # The former DAV parser stored literal XML entities, not decoded ETags.
        if rec is None or (rec["etag"] != etag and html.unescape(rec["etag"]) != etag):
            changed.append((href, etag))
    if scan_after is not None:
        # Rotate past tried entries so bad or slow sources do not starve later hrefs.
        changed.sort(key=lambda item: (item[0] <= scan_after, item[0]))
    report["deferred"] = len(changed)
    acquire_until = time.monotonic() + ACQUIRE_BUDGET_SECONDS
    for i, (href, etag) in enumerate(changed[:MAX_CHANGED_HREFS]):
        if i and time.monotonic() >= acquire_until:
            break  # leave time to apply and checkpoint work already acquired
        scan_after = href
        report["deferred"] -= 1
        rec = state.get(href)
        if rec is not None and not rec["gcal"]:
            rec["etag"] = etag
            checkpoint()
            continue
        try:
            data = get_ics(href)
            time.sleep(2.5)
            base, overrides = parse_ics(href, data)
            if not base and not overrides:
                raise ValueError("no VEVENT")
            if any(not e["uid"] or (e["status"].upper() != "CANCELLED" and not e["dtstart"])
                   for e in base + overrides):
                raise ValueError("invalid VEVENT")
        except Exception:
            log("CalDAV download or parse failed; retained for retry")
            report["errors"] += 1
            continue
        if rec is None:
            if overrides or any(event.get("has_recurrence_dates") for event in base):
                # Do not drop RECURRENCE-ID/EXDATE/RDATE or create a detached override.
                pending[href] = {"href": href, "reason": NEW_EXCEPTION_REVIEW, "at": TODAY.isoformat()}
                state[href] = {"etag": etag, "gcal": []}
                report["pending"] = len(pending)
                checkpoint()
            else:
                staged[href] = (etag, base)
        elif outside_mapped_window(rec, base, overrides):
            # A changed one-off must be downloaded before we know both dates are outside.
            rec["etag"] = etag
            checkpoint()
        elif all(e["status"].upper() == "CANCELLED" for e in base + overrides):
            candidates[href] = "cancelled"
        elif any(e["status"].upper() == "CANCELLED" for e in base + overrides):
            pending[href] = {"href": href, "reason": "partial-recurrence-cancellation",
                             "at": TODAY.isoformat()}
            rec["etag"] = etag
            checkpoint()
        else:
            try:
                updated = sync_edit_to_google(rec, base, overrides, checkpoint)
            except GoogleOwnershipError:
                mark_ownership_review(href, save=True)
                continue  # Keep the old ETag and ownership mapping for review/retry.
            if updated:
                report["updated"] += 1
                if pending.get(href, {}).get("reason") in ("complex-recurrence-edit", OWNERSHIP_REVIEW):
                    pending.pop(href)
                    report["pending"] = len(pending)
            else:
                pending[href] = {"href": href, "reason": "complex-recurrence-edit",
                                 "at": TODAY.isoformat()}
            rec["etag"] = etag
            checkpoint()
    # Checkpoint the rotation independently of ETags; staged work not yet written
    # retains the old state and will be considered again after rotation.
    if scan_after != persisted_scan_after:
        checkpoint()

    auto = []
    for href, reason in candidates.items():
        rec = state[href]
        eligible = [r for r in rec["gcal"] if r.get("id") and in_window(r) and not r.get("recurring")]
        master = any(r.get("id") and r.get("recurring") for r in rec["gcal"])
        if any(not is_sync_key(r.get("syncKey")) for r in rec["gcal"]):
            # No source UID can prove a vanished legacy mapping. Never discard
            # any part of the href, even when the old rows are outside the window.
            mark_ownership_review(href)
        elif master or href in pending:
            pending.setdefault(href, {"href": href, "reason": "recurring-series" if master else reason,
                                       "at": TODAY.isoformat()})
        elif eligible:
            auto.append((href, eligible))
        elif reason == "vanished":
            del state[href]
        else:
            rec["etag"] = etags[href]
    # The cap applies to the whole deletion set, not each scan slice. If unexamined
    # changed mappings can still be cancellations, keep known deletion candidates
    # untouched until the complete relevant set can be evaluated together.
    unscanned = changed[len(changed) - report["deferred"]:]
    if auto and any(any(in_window(row) and not row.get("recurring")
                        for row in state.get(href, {}).get("gcal", [])) for href, _ in unscanned):
        report["deferred"] += len(auto)
        auto = []
    elif sum(len(rows) for _, rows in auto) > AUTO_DELETE_CAP:
        for href, _ in auto:
            pending[href] = {"href": href, "reason": "over-cap", "at": TODAY.isoformat()}
        auto = []
    report["pending"] = len(pending)
    if pending != pending_before:
        checkpoint()
    for href, rows in auto:
        if DRY_RUN:
            report["deleted"] += len(rows)
            continue
        try:
            # Refuse the whole group if any target has the wrong owner before the first write.
            for row in rows:
                try:
                    payload = google.call("getManaged", managed_args(row))
                except GoogleEventAbsent:
                    continue  # delete rechecks the ID/key and independently confirms already_absent.
                recurrence, _, _ = google_event_readback(payload, row["id"])
                if recurrence:
                    raise GoogleUpdateError("Google deletion preflight found a recurring event")
            for row in rows:
                result = google.call("delete", managed_args(row))
                if result.get("status") not in ("deleted", "already_absent"):
                    raise GoogleUpdateError("Google deletion was not confirmed")
                state[href]["gcal"].remove(row)
                report["deleted"] += 1
                checkpoint()
        except GoogleOwnershipError:
            # The parent checks ownership again at mutation time. If it changed
            # after preflight, do not attempt any more deletes for this href.
            mark_ownership_review(href, save=True)
            continue
        if not any(r.get("id") and in_window(r) for r in state[href]["gcal"]):
            if candidates[href] == "vanished":
                del state[href]
            else:
                state[href]["etag"] = etags[href]

    # ---- new / changed hrefs ----
    gindex = None
    def google_index():
        nonlocal gindex
        if gindex is None:
            payload = google.call("listWindow", {
                "timeMin": WIN_START.isoformat() + "T00:00:00+08:00",
                "timeMax": (WIN_END + timedelta(days=1)).isoformat() + "T00:00:00+08:00",
            })
            gindex = []
            for event in listed_events(payload):
                if event.get("status") == "cancelled":
                    continue
                start = read_time(event.get("start"))
                summary, key = event.get("summary", ""), event.get("syncKey")
                if not isinstance(summary, str) or (key is not None and not isinstance(key, str)):
                    raise GoogleUpdateError("invalid Google event listing metadata")
                day = start.astimezone(TZ).date() if isinstance(start, datetime) else start
                gindex.append((day.isoformat(), norm_title(summary), key))
        return gindex

    def apply_new_href(all_ev, records):
        for ev in all_ev:
            if ev["status"].upper() == "CANCELLED":
                continue
            if ev["recurrence_id"] or not ev["rrule"]:
                gid, ds, key = gcal_insert(ev)
                if gid:
                    records.append({"id": gid, "title": ev["summary"], "date": ds, "syncKey": key})
                report["added"] += 1
            else:
                # A past insert may have succeeded without a local state write.
                # Check the master key before comparing expanded Google occurrences.
                source_day = ev["dtstart"][:10]
                series_key = sync_key(ev, source_day, True)
                if not DRY_RUN and (prior := find_insert(series_key)):
                    prior_insert_needs_review(prior, source_day, series_key, as_rule=True)
                try:
                    ds0 = datetime.fromisoformat(ev["dtstart"])
                    rule = rrulestr(ev["rrule"], dtstart=ds0)
                    first = datetime.combine(WIN_START, datetime.min.time(), ds0.tzinfo)
                    last = datetime.combine(WIN_END, datetime.max.time(), ds0.tzinfo)
                    inst = []
                    for occurrence in rule.xafter(first, inc=True):
                        if occurrence > last:
                            break
                        if len(inst) == MAX_RECURRENCE_OCCURRENCES:
                            raise ValueError("too many occurrences")
                        inst.append(occurrence.date().isoformat())
                except (TypeError, ValueError, OverflowError):
                    # A malformed rule is not confirmation that this is a one-off event.
                    raise GoogleUpdateError("could not safely expand source recurrence") from None
                nt = norm_title(ev["summary"])
                idx = google_index()
                keys = {key for _, _, key in idx if key is not None}
                recovered_days = {d for d in inst if sync_key(ev, d, False) in keys}
                if recovered_days:
                    # Do not create remaining occurrences while a prior partial insertion is ambiguous.
                    day = min(recovered_days)
                    key = sync_key(ev, day, False)
                    if not DRY_RUN and (prior := find_insert(key)):
                        prior_insert_needs_review(prior, day, key)
                    raise ReusedGoogleEvent(None)
                dup = {d for d in inst if any(gd == d and (nt in gt or gt in nt) for gd, gt, _ in idx)}
                new_inst = [d for d in inst if d not in dup]
                if not inst:
                    gid, ds, key = gcal_insert(ev)
                    if gid:
                        records.append({"id": gid, "title": ev["summary"], "date": ds, "syncKey": key})
                    report["added"] += 1
                elif not new_inst:
                    continue
                elif not dup:
                    gid, ds, key = gcal_insert(ev, as_rule=True)
                    if gid:
                        records.append({"id": gid, "title": ev["summary"], "date": ds,
                                        "recurring": True, "syncKey": key})
                    report["added"] += 1
                else:
                    if len(set(new_inst)) != len(new_inst):
                        raise GoogleUpdateError("source recurrence is ambiguous at the per-day sync key")
                    anchor = source_datetime(ev["dtstart"])
                    dur = (source_datetime(ev["dtend"]) - anchor) if ev["dtend"] else timedelta(hours=1)
                    for d in new_inst:
                        t0 = datetime.combine(date.fromisoformat(d), anchor.timetz())
                        gid, ds, key = gcal_insert(ev, t0.isoformat(), (t0 + dur).isoformat())
                        if gid:
                            records.append({"id": gid, "title": ev["summary"], "date": ds, "syncKey": key})
                        report["added"] += 1
                    idx.extend((d, nt, sync_key(ev, d, False)) for d in new_inst)
    for href, (etag, all_ev) in staged.items():
        records = []
        try:
            apply_new_href(all_ev, records)
        except ReusedGoogleEvent as reused:
            if reused.row is not None:
                records.append(reused.row)
            # The old event's key proves identity, not that its current content
            # corresponds to this newly downloaded ETag.
            pending[href] = {"href": href, "reason": REUSED_INSERT_REVIEW, "at": TODAY.isoformat()}
            state[href] = {"etag": "", "gcal": records}
            report["pending"] = len(pending)
        else:
            state[href] = {"etag": etag, "gcal": records}
        checkpoint()
    checkpoint()
    report["pending"] = len(pending)


def main(argv=None):
    global DRY_RUN, CALENDAR_PATH, google
    parser = argparse.ArgumentParser(description=__doc__)
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--dry-run", action="store_true", help="preview without calendar/state writes (default)")
    mode.add_argument("--check-google", action="store_true", help="check only the parent Google connection")
    mode.add_argument("--apply", action="store_true", help="explicitly enable calendar and state writes")
    args = parser.parse_args(argv)
    DRY_RUN = not args.apply
    report = {"status": "ok", "mode": "check-google" if args.check_google else "dry-run" if DRY_RUN else "apply",
              "added": 0, "deleted": 0, "pending": 0, "updated": 0, "errors": 0, "deferred": 0}
    os.umask(0o077)
    try:
        with ExitStack() as stack:
            # Never open the local configuration or state without the parent pipes.
            incoming = stack.enter_context(pipe_file(3, "rb"))
            outgoing = stack.enter_context(pipe_file(4, "wb"))
            google = GooglePipe(incoming, outgoing)
            directory = HIDDEN.lstat()
            if (not stat.S_ISDIR(directory.st_mode) or directory.st_uid != os.geteuid()
                    or directory.st_mode & 0o022):
                raise ValueError("unsafe configuration directory")
            if not args.check_google:
                lock = stack.enter_context(open_local(HIDDEN / ".wecom-sync.lock", os.O_WRONLY | os.O_CREAT | os.O_APPEND))
                fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            CALENDAR_PATH, account = load_settings(args.check_google)
            if google.call("check", {"account": account}).get("ok") is not True:
                raise GoogleUpdateError("Google preflight was not confirmed")
            if not args.check_google:
                sync_delta(report)
    except GoogleUpdateError as error:
        log(str(error))  # Only worker-authored messages; the parent error payload is never logged.
        report["errors"] += 1
    except Exception:
        # Local configuration and network exceptions may embed private paths or material.
        log("WeCom sync aborted before normal completion")
        report["errors"] += 1
    if report["errors"]:
        report["status"] = "error"
    print(json.dumps(report, separators=(",", ":")), flush=True)
    return int(bool(report["errors"]))


if __name__ == "__main__":
    sys.exit(main())
