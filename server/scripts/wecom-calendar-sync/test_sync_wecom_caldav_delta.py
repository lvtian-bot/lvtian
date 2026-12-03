"""Offline tests: no live CalDAV, Google account, configuration or state."""
import importlib.util
import io
import json
import tempfile
import unittest
from contextlib import contextmanager, nullcontext, redirect_stdout, redirect_stderr
from datetime import date
from pathlib import Path
from unittest.mock import Mock, call, patch


SPEC = importlib.util.spec_from_file_location(
    "wecom_gcal", Path(__file__).with_name("sync-wecom-caldav-delta.py"))
sync = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(sync)


class PipeTests(unittest.TestCase):
    account = "synthetic+wecom@example.invalid"

    @contextmanager
    def synthetic_settings(self, account, calendar=False):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            path = root / "settings.json"
            data = {} if account is None else {"google_account": account}
            if calendar:
                data["wecom_calendar_path"] = "/calendar/1234/"
            path.write_text(json.dumps(data), encoding="utf-8")
            path.chmod(0o600)
            with patch.object(sync, "HIDDEN", root):
                yield root

    def test_serial_ndjson(self):
        requests = io.BytesIO()
        responses = io.BytesIO(b'{"id":1,"data":{"ok":true}}\n'
                               b'{"id":2,"data":{"events":[],"complete":true}}\n')
        pipe = sync.GooglePipe(responses, requests)
        self.assertEqual(pipe.call("check", {"account": self.account}), {"ok": True})
        self.assertEqual(pipe.call("findBySyncKey", {"key": "a" * 64}), {"events": [], "complete": True})
        self.assertEqual([json.loads(line) for line in requests.getvalue().splitlines()], [
            {"id": 1, "op": "check", "args": {"account": self.account}},
            {"id": 2, "op": "findBySyncKey", "args": {"key": "a" * 64}},
        ])

    def test_bad_responses_fail_without_leaking_payload(self):
        for frame in (b'', b'{"id":1,"data":{}}', b'{"id":9,"data":{}}\n',
                      b'{"id":true,"data":{}}\n', b'{"id":1,"data":{},"error":{}}\n',
                      b'{"id":1,"data":{},"data":{}}\n', b'{"id":1,"data":{"bad":NaN}}\n',
                      b'{"id":1,"error":{"message":"Synthetic secret"}}\n', b'\xff\n'):
            with self.subTest(frame=frame):
                with self.assertRaises(sync.GoogleUpdateError) as error:
                    sync.GooglePipe(io.BytesIO(frame), io.BytesIO()).call("check", {})
                self.assertNotIn("Synthetic secret", str(error.exception))

    def test_only_recognized_parent_ownership_and_absence_errors_are_recoverable(self):
        for op, code, expected in (
                ("getManaged", "calendar_sync_not_managed", sync.GoogleOwnershipError),
                ("patch", "calendar_sync_owner_mismatch", sync.GoogleOwnershipError),
                ("delete", "calendar_sync_owner_mismatch", sync.GoogleOwnershipError),
                ("getManaged", "calendar_sync_not_found", sync.GoogleEventAbsent),
                ("delete", "calendar_sync_not_found", sync.GoogleUpdateError),
                ("insert", "calendar_sync_not_managed", sync.GoogleUpdateError),
                ("getManaged", "calendar_sync_unavailable", sync.GoogleUpdateError)):
            with self.subTest(op=op, code=code):
                reply = (json.dumps({"id": 1, "error": code}) + "\n").encode()
                with self.assertRaises(sync.GoogleUpdateError) as err:
                    sync.GooglePipe(io.BytesIO(reply), io.BytesIO()).call(op, {})
                self.assertIs(type(err.exception), expected)
                self.assertNotIn(code, str(err.exception))

    def test_list_requires_positive_completeness_and_distinct_event_ids(self):
        for payload in ({"events": []}, {"complete": 1, "events": []}, {"complete": True, "events": None},
                        {"complete": True, "events": [{"id": "x"}, {"id": "x"}]}):
            with self.subTest(payload=payload), self.assertRaises(sync.GoogleUpdateError):
                sync.listed_events(payload)

    def test_check_google_only_binds_account_via_fds_and_emits_one_stdout_record(self):
        requests = io.BytesIO()
        with (self.synthetic_settings(self.account) as root,
              patch.object(sync, "pipe_file", side_effect=[io.BytesIO(b'{"id":1,"data":{"ok":true}}\n'),
                                                           nullcontext(requests)]) as open_pipe,
              patch.object(sync.os, "umask"), patch.object(sync, "load_current_state") as state,
              patch.object(sync, "load_caldav_auth") as caldav, redirect_stdout(io.StringIO()) as out,
              redirect_stderr(io.StringIO()) as err):
            self.assertEqual(sync.main(["--check-google"]), 0)
            self.assertFalse((root / ".wecom-sync.lock").exists())
        self.assertEqual(open_pipe.call_args_list, [call(3, "rb"), call(4, "wb")])
        caldav.assert_not_called()
        state.assert_not_called()
        self.assertEqual(json.loads(requests.getvalue()), {"id": 1, "op": "check", "args": {"account": self.account}})
        self.assertNotIn(self.account, out.getvalue() + err.getvalue())
        self.assertEqual(json.loads(out.getvalue()),
                         {"status": "ok", "mode": "check-google", "added": 0, "deleted": 0,
                          "pending": 0, "updated": 0, "errors": 0, "deferred": 0})

    def test_missing_or_invalid_account_cannot_reach_parent_or_caldav(self):
        for invalid in (None, "not-an-email", "name@example.invalid\n", "name@-example.invalid"):
            with self.subTest(invalid=invalid):
                requests = io.BytesIO()
                with (self.synthetic_settings(invalid, calendar=True),
                      patch.object(sync, "pipe_file", side_effect=[io.BytesIO(), nullcontext(requests)]),
                      patch.object(sync.os, "umask"), patch.object(sync, "load_caldav_auth") as caldav,
                      patch.object(sync, "load_current_state") as state, redirect_stdout(io.StringIO()) as out,
                      redirect_stderr(io.StringIO())):
                    self.assertEqual(sync.main(["--apply"]), 1)
                self.assertEqual(requests.getvalue(), b"")
                caldav.assert_not_called()
                state.assert_not_called()
                self.assertEqual(json.loads(out.getvalue())["errors"], 1)

    def test_parent_denial_blocks_caldav_and_state_for_apply_and_preview(self):
        for mode in ("--apply", "--dry-run"):
            with self.subTest(mode=mode):
                requests = io.BytesIO()
                response = io.BytesIO(json.dumps({"id": 1, "error": self.account}).encode() + b"\n")
                with (self.synthetic_settings(self.account, calendar=True),
                      patch.object(sync, "pipe_file", side_effect=[response, nullcontext(requests)]),
                      patch.object(sync.os, "umask"), patch.object(sync, "load_caldav_auth") as caldav,
                      patch.object(sync, "load_current_state") as state, redirect_stdout(io.StringIO()) as out,
                      redirect_stderr(io.StringIO()) as err):
                    self.assertEqual(sync.main([mode]), 1)
                caldav.assert_not_called()
                state.assert_not_called()
                self.assertEqual(json.loads(requests.getvalue()),
                                 {"id": 1, "op": "check", "args": {"account": self.account}})
                self.assertNotIn(self.account, out.getvalue() + err.getvalue())

    def test_missing_parent_pipe_does_not_open_configuration(self):
        with (patch.object(sync, "pipe_file", side_effect=OSError("Synthetic secret")),
              patch.object(sync.os, "umask"), patch.object(sync, "load_settings") as settings,
              patch.object(sync, "open_local") as local, redirect_stdout(io.StringIO()) as out,
              redirect_stderr(io.StringIO()) as err):
            self.assertEqual(sync.main(["--apply"]), 1)
        settings.assert_not_called()
        local.assert_not_called()
        self.assertEqual(json.loads(out.getvalue())["status"], "error")
        self.assertNotIn("Synthetic secret", err.getvalue())


class DeltaTests(unittest.TestCase):
    event_id = "syntheticevent001"
    href = "/calendar/1234/fake.ics"
    stored_key = "b" * 64

    def setUp(self):
        self.rpc = Mock()
        self.enterContext(patch.multiple(sync, DRY_RUN=False, google=self.rpc, CALENDAR_PATH="/calendar/1234/",
                                         TODAY=date(2030, 2, 1), WIN_START=date(2030, 1, 1),
                                         WIN_END=date(2030, 12, 31), create=True))
        self.row = {"id": self.event_id, "title": "Old summary", "date": "2030-02-01", "syncKey": self.stored_key}
        self.rec = {"etag": "old", "gcal": [self.row]}

    def source(self, all_day=False):
        return {"all_day": all_day, "rrule": None, "status": "", "location": "",
                "summary": "Synthetic new summary", "description": "Synthetic private description",
                "dtstart": "2030-02-02" if all_day else "2030-02-02T09:00:00",
                "dtend": "2030-02-04" if all_day else "2030-02-02T10:30:00+08:00",
                "href": self.href, "uid": "synthetic-uid", "recurrence_id": None}

    def google(self, all_day=False, after=False):
        if after:
            body, _ = sync.gcal_body(self.source(all_day))
            start, end = body["start"], body["end"]
        else:
            start, end = ({"date": "2030-02-01"}, {"date": "2030-02-02"}) if all_day else (
                {"dateTime": "2030-02-01T09:00:00+08:00", "timeZone": "Asia/Shanghai"},
                {"dateTime": "2030-02-01T10:00:00+08:00"})
        return {"id": self.event_id, "start": start, "end": end,
                "attendees": [{"email": "preserved@example.invalid"}],
                "extendedProperties": {"private": {"wecomSyncKey": "preserved"}},
                "reminders": {"useDefault": False}}

    def assert_patch(self, old_all_day, all_day):
        ev = self.source(all_day)
        self.rpc.call.side_effect = [{"event": self.google(old_all_day)}, {"event": self.google(all_day, after=True)}]
        self.assertTrue(sync.sync_edit_to_google(self.rec, [ev], []))
        read, write = self.rpc.call.call_args_list
        self.assertEqual(read, call("getManaged", {"eventId": self.event_id, "expectedSyncKey": self.stored_key}))
        self.assertEqual(write.args[0], "patch")
        self.assertEqual({k: v for k, v in write.args[1].items() if k != "event"},
                         {"eventId": self.event_id, "expectedSyncKey": self.stored_key, "expectedRecurrence": []})
        self.assertEqual(self.row, {"id": self.event_id, "title": ev["summary"], "date": "2030-02-02",
                                    "syncKey": self.stored_key})
        return write.args[1]["event"]

    def test_all_day_to_timed_sends_only_owned_fields_without_using_null(self):
        self.assertEqual(self.assert_patch(old_all_day=True, all_day=False), {
            "summary": "Synthetic new summary", "description": "从企业微信日历同步\nSynthetic private description",
            "location": "",
            "start": {"dateTime": "2030-02-02T09:00:00+08:00", "timeZone": "Asia/Shanghai"},
            "end": {"dateTime": "2030-02-02T10:30:00+08:00", "timeZone": "Asia/Shanghai"}})

    def test_timed_to_all_day_sends_exclusive_end_without_old_type(self):
        self.assertEqual(self.assert_patch(old_all_day=False, all_day=True), {
            "summary": "Synthetic new summary", "description": "从企业微信日历同步\nSynthetic private description",
            "location": "", "start": {"date": "2030-02-02"}, "end": {"date": "2030-02-04"}})

    def test_same_type_updates_use_same_parent_operation(self):
        for all_day in (False, True):
            with self.subTest(all_day=all_day):
                self.rpc.call.reset_mock()
                body = self.assert_patch(old_all_day=all_day, all_day=all_day)
                self.assertEqual(body.get("start"), self.google(all_day, after=True)["start"])

    def test_invalid_readback_cannot_write(self):
        for fields in ({"id": "otherid"}, {"end": {"dateTime": "2030-02-01T10:00:00+08:00"}},
                       {"end": {"dateTime": "2030-02-01T10:00:00+08:00", "date": "2030-02-01"}},
                       {"recurringEventId": "series1"}, {"start": {"date": "2030-02-30"}},
                       {"recurrence": "invalid"}):
            with self.subTest(fields=fields):
                self.rpc.call.reset_mock()
                self.rpc.call.return_value = {"event": self.google(True) | fields}
                with self.assertRaises(sync.GoogleUpdateError):
                    sync.sync_edit_to_google(self.rec, [self.source(False)], [])
                self.rpc.call.assert_called_once_with("getManaged", {"eventId": self.event_id, "expectedSyncKey": self.stored_key})
                self.assertEqual(self.row["date"], "2030-02-01")

    def test_series_with_changed_rule_still_needs_review(self):
        self.row["recurring"] = True
        self.rpc.call.return_value = {"event": self.google(True) | {"recurrence": ["RRULE:FREQ=DAILY"]}}
        self.assertFalse(sync.sync_edit_to_google(self.rec, [self.source() | {"rrule": "FREQ=WEEKLY"}], []))
        self.rpc.call.assert_called_once_with("getManaged", {"eventId": self.event_id, "expectedSyncKey": self.stored_key})

    def test_series_passes_expected_rule_but_does_not_send_recurrence_in_patch_body(self):
        self.row["recurring"] = True
        expected = {"recurrence": ["RRULE:FREQ=WEEKLY"]}
        self.rpc.call.side_effect = [{"event": self.google() | expected}, {"event": self.google(after=True) | expected}]
        self.assertTrue(sync.sync_edit_to_google(self.rec, [self.source() | {"rrule": "FREQ=WEEKLY"}], []))
        args = self.rpc.call.call_args.args[1]
        self.assertEqual(args["expectedRecurrence"], expected["recurrence"])
        self.assertNotIn("recurrence", args["event"])

    def test_dry_run_single_event_does_not_use_google_or_write_local_state(self):
        with patch.object(sync, "DRY_RUN", True), self.mock_delta() as save:
            self.assertEqual(self.run_delta()["updated"], 1)
        self.rpc.call.assert_not_called()
        save["save_current_state"].assert_not_called()

    @contextmanager
    def mock_delta(self, state=None, tags=None, source=None, pending=None, scan_after=None):
        loaded = ({self.href: self.rec} if state is None else state, {} if pending is None else pending, scan_after)
        mocks = dict(load_caldav_auth=Mock(), sess=Mock(),
                     load_current_state=Mock(return_value=loaded),
                     propfind_etags=Mock(return_value={self.href: "new"} if tags is None else tags),
                     get_ics=Mock(), parse_ics=Mock(return_value=([self.source() if source is None else source], [])),
                     save_current_state=Mock())
        with patch.multiple(sync, **mocks):
            yield mocks

    def run_delta(self):
        report = dict(added=0, deleted=0, pending=0, updated=0, errors=0, deferred=0)
        with patch.object(sync.time, "sleep"):
            sync.sync_delta(report)
        return report

    def test_failed_patch_keeps_mapping_and_etag_and_stops_the_job(self):
        self.rpc.call.side_effect = [{"event": self.google(True)}, sync.GoogleUpdateError("patch refused")]
        with self.mock_delta() as mocks, self.assertRaisesRegex(sync.GoogleUpdateError, "patch refused"):
            self.run_delta()
        self.assertEqual(self.rec["etag"], "old")
        self.assertEqual(self.row["date"], "2030-02-01")
        self.assertEqual(self.rpc.call.call_count, 2)
        mocks["save_current_state"].assert_not_called()

    def test_unconfirmed_patch_does_not_advance_etag_even_if_type_changed(self):
        for after in (self.google(True), self.google(False)):
            with self.subTest(after=after):
                self.rpc.call.side_effect = [{"event": self.google(True)}, {"event": after}]
                with self.mock_delta(), self.assertRaisesRegex(sync.GoogleUpdateError, "did not confirm"):
                    self.run_delta()
                self.assertEqual(self.rec["etag"], "old")

    def test_successful_patch_advances_etag(self):
        self.rpc.call.side_effect = [{"event": self.google(True)}, {"event": self.google(after=True)}]
        with self.mock_delta() as mocks:
            self.assertEqual(self.run_delta()["updated"], 1)
        self.assertEqual(self.rec["etag"], "new")
        self.assertEqual(self.row["id"], self.event_id)
        mocks["save_current_state"].assert_called_with({self.href: self.rec}, {}, self.href)

    def test_legacy_edit_checkpoints_key_before_date_move_and_reuses_it_on_later_edit(self):
        self.row.pop("syncKey")
        source = self.source()
        original = sync.sync_key(source, "2030-02-01", False)
        sequence = []

        def respond(op, args):
            sequence.append(op)
            self.assertEqual(args["expectedSyncKey"], original)
            return {"event": self.google(after=(op == "patch"))}

        def save(state, _pending, _cursor):
            row = state[self.href]["gcal"][0]
            sequence.append((state[self.href]["etag"], row["date"], row["syncKey"]))

        self.rpc.call.side_effect = respond
        with self.mock_delta() as mocks:
            mocks["save_current_state"].side_effect = save
            self.assertEqual(self.run_delta()["updated"], 1)
        self.assertEqual(sequence[:4], ["getManaged", ("old", "2030-02-01", original), "patch",
                                        ("new", "2030-02-02", original)])

        second = source | {"dtstart": "2030-02-03T09:00:00", "dtend": "2030-02-03T10:30:00+08:00"}
        body, _ = sync.gcal_body(second)
        self.rpc.call.reset_mock()
        self.rpc.call.side_effect = [{"event": self.google(after=True)},
                                     {"event": self.google() | {"start": body["start"], "end": body["end"]}}]
        self.assertTrue(sync.sync_edit_to_google(self.rec, [second], []))
        self.assertEqual(self.row["syncKey"], original)
        self.assertEqual(self.row["date"], "2030-02-03")
        self.assertEqual([op.args[1]["expectedSyncKey"] for op in self.rpc.call.call_args_list], [original, original])

    def test_unmanaged_legacy_edit_keeps_etag_and_does_not_block_other_hrefs(self):
        self.row.pop("syncKey")
        other = "/calendar/1234/second.ics"
        other_id, other_key = "otherid", "c" * 64
        other_row = self.row | {"id": other_id, "syncKey": other_key}
        state = {self.href: self.rec, other: {"etag": "old", "gcal": [other_row]}}
        self.rpc.call.side_effect = [sync.GoogleOwnershipError(), {"event": self.google() | {"id": other_id}},
                                     {"event": self.google(after=True) | {"id": other_id}}]
        with self.mock_delta(state=state, tags={self.href: "new", other: "new"}) as mocks:
            report = self.run_delta()
        self.assertEqual((report["pending"], report["updated"], report["errors"]), (1, 1, 0))
        self.assertEqual(state[self.href]["etag"], "old")
        self.assertNotIn("syncKey", self.row)
        self.assertEqual(state[other]["etag"], "new")
        self.assertEqual(mocks["save_current_state"].call_args.args[1][self.href]["reason"], sync.OWNERSHIP_REVIEW)
        actual = [(c.args[0], c.args[1]["eventId"]) for c in self.rpc.call.call_args_list]
        self.assertEqual(actual, [("getManaged", self.event_id), ("getManaged", other_id), ("patch", other_id)])

    def test_unhealthy_listing_does_not_delete_or_save(self):
        with self.mock_delta(tags={}) as mocks, self.assertRaisesRegex(ValueError, "unhealthy"):
            self.run_delta()
        self.rpc.call.assert_not_called()
        mocks["save_current_state"].assert_not_called()

    def test_cancelled_delete_requires_confirmation(self):
        source = self.source() | {"status": "CANCELLED"}
        self.rpc.call.side_effect = [{"event": self.google()}, {"status": "unknown"}]
        with self.mock_delta(source=source) as mocks, self.assertRaisesRegex(sync.GoogleUpdateError, "not confirmed"):
            self.run_delta()
        self.assertEqual(self.rec, {"etag": "old", "gcal": [self.row]})
        mocks["save_current_state"].assert_called_once_with({self.href: self.rec}, {}, self.href)
        self.rpc.call.reset_mock()
        self.rpc.call.side_effect = [sync.GoogleEventAbsent(), {"status": "already_absent"}]
        with self.mock_delta(source=source):
            self.assertEqual(self.run_delta()["deleted"], 1)
        self.assertEqual(self.rec, {"etag": "new", "gcal": []})
        identity = {"eventId": self.event_id, "expectedSyncKey": self.stored_key}
        self.assertEqual(self.rpc.call.call_args_list, [call("getManaged", identity), call("delete", identity)])

    def test_group_with_out_of_window_legacy_row_is_reviewed_without_any_google_request(self):
        self.rec["gcal"].append({"id": "legacyid", "date": "2020-02-01"})
        elsewhere = {f"/calendar/1234/unchanged{i}.ics": {"etag": "old", "gcal": []} for i in range(4)}
        state = {self.href: self.rec, **elsewhere}
        with self.mock_delta(state=state, tags={href: "old" for href in elsewhere}) as mocks:
            run = self.run_delta()
        self.assertEqual((run["pending"], run["deleted"]), (1, 0))
        self.rpc.call.assert_not_called()
        self.assertIs(state[self.href], self.rec)
        self.assertEqual(len(self.rec["gcal"]), 2)
        self.assertEqual(mocks["save_current_state"].call_args.args[1][self.href]["reason"], sync.OWNERSHIP_REVIEW)

    def test_wrong_owner_on_second_delete_preflight_preserves_entire_group(self):
        self.rec["gcal"].append({"id": "secondary", "date": "2030-02-01", "syncKey": "a" * 64})
        self.rpc.call.side_effect = [{"event": self.google()}, sync.GoogleOwnershipError()]
        with self.mock_delta(source=self.source() | {"status": "CANCELLED"}) as mocks:
            run = self.run_delta()
        self.assertEqual((run["pending"], run["deleted"], run["errors"]), (1, 0, 0))
        self.assertEqual(self.rpc.call.call_args_list, [
            call("getManaged", {"eventId": self.event_id, "expectedSyncKey": self.stored_key}),
            call("getManaged", {"eventId": "secondary", "expectedSyncKey": "a" * 64}),
        ])
        self.assertEqual(len(self.rec["gcal"]), 2)
        self.assertEqual(self.rec["etag"], "old")
        self.assertEqual(mocks["save_current_state"].call_args.args[1][self.href]["reason"], sync.OWNERSHIP_REVIEW)

    def test_owner_change_after_preflight_abandons_remaining_deletes_in_group(self):
        self.rec["gcal"].extend([{"id": f"secondary{n}", "date": "2030-02-01", "syncKey": f"{n:064x}"}
                                 for n in range(2)])
        ids = [r["id"] for r in self.rec["gcal"]]
        self.rpc.call.side_effect = ([{"event": self.google() | {"id": event_id}} for event_id in ids]
                                     + [{"status": "deleted"}, sync.GoogleOwnershipError()])
        with self.mock_delta(source=self.source() | {"status": "CANCELLED"}) as mocks:
            run = self.run_delta()
        requests = [(request.args[0], request.args[1]["eventId"]) for request in self.rpc.call.call_args_list]
        self.assertEqual(requests, [("getManaged", id_) for id_ in ids] + [("delete", id_) for id_ in ids[:2]])
        self.assertEqual((run["pending"], run["deleted"], run["errors"]), (1, 1, 0))
        self.assertEqual([r["id"] for r in self.rec["gcal"]], ids[1:])
        self.assertEqual(mocks["save_current_state"].call_args.args[1][self.href]["reason"], sync.OWNERSHIP_REVIEW)

    def test_delete_cap_counts_google_rows_across_cancelled_and_vanished_hrefs(self):
        vanished = "/calendar/1234/vanished.ics"
        state = {self.href: self.rec, vanished: {"etag": "old", "gcal": [
            {"id": f"test{i}", "date": "2030-02-01", "syncKey": f"{i:064x}"} for i in range(5)]}}
        for i in range(4):
            state[f"/calendar/1234/unchanged{i}.ics"] = {"etag": "old", "gcal": []}
        tags = {href: ("new" if href == self.href else "old") for href in state if href != vanished}
        with self.mock_delta(state=state, tags=tags, source=self.source() | {"status": "CANCELLED"}) as mocks:
            report = self.run_delta()
        self.assertEqual((report["deleted"], report["pending"]), (0, 2))
        self.rpc.call.assert_not_called()
        pending = mocks["save_current_state"].call_args.args[1]
        self.assertEqual({href: row["reason"] for href, row in pending.items()},
                         {self.href: "over-cap", vanished: "over-cap"})

    def test_reused_insert_with_legacy_key(self):
        self.rpc.call.return_value = {"events": [{"id": self.event_id}], "complete": True}
        ev = self.source()
        expected_key = "e243c87f35cefec6c579ea4130ceff51f141fb7afaafbea842be8afd4655eede"
        with self.assertRaises(sync.ReusedGoogleEvent) as err:
            sync.gcal_insert(ev)
        self.assertEqual(err.exception.row, {"id": self.event_id, "date": "2030-02-02", "syncKey": expected_key})
        self.rpc.call.assert_called_once_with("findBySyncKey", {"key": expected_key})

    def test_recurring_retry_recovers_own_instance_even_when_external_duplicate_exists(self):
        ev = self.source() | {"rrule": "FREQ=DAILY;COUNT=2"}
        instance_key = sync.sync_key(ev, "2030-02-02", False)
        self.rpc.call.side_effect = [
            {"complete": True, "events": []},
            {"complete": True, "events": [
                {"id": "own", "start": {"date": "2030-02-02"}, "summary": ev["summary"], "syncKey": instance_key},
                {"id": "other1", "start": {"date": "2030-02-02"}, "summary": ev["summary"]},
                {"id": "other2", "start": {"date": "2030-02-03"}, "summary": ev["summary"]}]},
            {"complete": True, "events": [{"id": "own"}]},
        ]
        with self.mock_delta(state={}, source=ev) as mocks:
            run = self.run_delta()
        self.assertEqual((run["added"], run["pending"]), (0, 1))
        saved, pending, _ = mocks["save_current_state"].call_args.args
        self.assertEqual(saved[self.href], {"etag": "", "gcal": [{"id": "own", "date": "2030-02-02",
                                                                  "syncKey": instance_key}]})
        self.assertEqual(pending[self.href]["reason"], sync.REUSED_INSERT_REVIEW)
        self.assertEqual([c.args[0] for c in self.rpc.call.call_args_list],
                         ["findBySyncKey", "listWindow", "findBySyncKey"])

    def test_new_recurrence_exceptions_quarantine_whole_href_before_any_write(self):
        parse_ics = sync.parse_ics
        header = "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:-//Synthetic//Test//EN\r\n"
        master = ("BEGIN:VEVENT\r\nUID:synthetic-series\r\nDTSTART;VALUE=DATE:20300202\r\n"
                  "RRULE:FREQ=DAILY;COUNT=3\r\n")
        detached = "BEGIN:VEVENT\r\nUID:synthetic-series\r\nRECURRENCE-ID;VALUE=DATE:20300203\r\n"
        end = "END:VEVENT\r\n"
        cases = (master + end + detached + "STATUS:CANCELLED\r\n" + end,
                 master + end + detached + "DTSTART;VALUE=DATE:20300205\r\n" + end,
                 master + "EXDATE;VALUE=DATE:20300203\r\n" + end,
                 master + "RDATE;VALUE=DATE:20300205\r\n" + end)
        other_href = "/calendar/1234/good.ics"
        good = self.source() | {"href": other_href}
        for event_text in cases:
            with self.subTest(event_text=event_text):
                state = {}
                pending = {}
                self.rpc.call.reset_mock()
                self.rpc.call.side_effect = [{"complete": True, "events": []},
                                             {"event": {"id": self.event_id}, "reused": False}]
                raw = (header + event_text + "END:VCALENDAR\r\n").encode()
                with self.mock_delta(state=state, tags={self.href: "new", other_href: "new"}, pending=pending) as mocks:
                    mocks["parse_ics"].side_effect = lambda href, _: (parse_ics(href, raw) if href == self.href
                                                                     else ([good], []))
                    report = self.run_delta()
                self.assertEqual((report["pending"], report["added"], report["errors"]), (1, 1, 0))
                self.assertEqual(state[self.href], {"etag": "new", "gcal": []})
                self.assertEqual(pending[self.href]["reason"], sync.NEW_EXCEPTION_REVIEW)
                key = sync.sync_key(good, "2030-02-02", False)
                self.assertEqual(self.rpc.call.call_args_list[0], call("findBySyncKey", {"key": key}))
                self.assertEqual([c.args[0] for c in self.rpc.call.call_args_list], ["findBySyncKey", "insert"])

    def test_previously_outside_oneoff_can_reenter_with_same_id_and_key(self):
        self.row["date"] = "2029-12-31"
        body = self.google(after=True) | {"id": self.event_id}
        self.rpc.call.side_effect = [{"event": self.google()}, {"event": body}]
        with self.mock_delta() as mocks:
            self.assertEqual(self.run_delta()["updated"], 1)
            mocks["get_ics"].assert_called_once_with(self.href)
        first, second = self.rpc.call.call_args_list
        self.assertEqual(first, call("getManaged", {"eventId": self.event_id, "expectedSyncKey": self.stored_key}))
        self.assertEqual(second.args[1]["eventId"], self.event_id)
        self.assertEqual(second.args[1]["expectedSyncKey"], self.stored_key)
        self.assertEqual(self.row["date"], "2030-02-02")
        self.assertEqual(self.rec["etag"], "new")

    def test_outside_oneoff_is_downloaded_but_unchanged_if_both_days_are_outside(self):
        self.row["date"] = "2029-12-31"
        source = self.source(True) | {"dtstart": "2029-12-30", "dtend": "2029-12-31"}
        with self.mock_delta(source=source) as mocks:
            self.assertEqual(self.run_delta()["updated"], 0)
            mocks["get_ics"].assert_called_once_with(self.href)
        self.rpc.call.assert_not_called()
        self.assertEqual(self.row["date"], "2029-12-31")
        self.assertEqual(self.rec["etag"], "new")

    def test_failed_reentry_does_not_checkpoint_the_new_etag(self):
        self.row["date"] = "2029-12-31"
        self.rpc.call.side_effect = [{"event": self.google()}, sync.GoogleUpdateError("synthetic patch failed")]
        with self.mock_delta() as mocks, self.assertRaises(sync.GoogleUpdateError):
            self.run_delta()
        mocks["save_current_state"].assert_not_called()
        self.assertEqual(self.rec["etag"], "old")

    def test_both_prior_insert_paths_preserve_mapping_without_advancing_source_etag(self):
        for recovered_by_find in (False, True):
            with self.subTest(recovered_by_find=recovered_by_find):
                self.rpc.call.reset_mock()
                empty = {"complete": True, "events": []}
                old = {"id": self.event_id}
                self.rpc.call.side_effect = ([{"complete": True, "events": [old]}] if recovered_by_find else
                                             [empty, {"event": old, "reused": True}])
                changed = self.source() | {"summary": "Updated after the interrupted run"}
                state, pending = {}, {}
                with self.mock_delta(state=state, pending=pending, source=changed):
                    report = self.run_delta()
                self.assertEqual((report["added"], report["pending"], report["errors"]), (0, 1, 0))
                key = sync.sync_key(changed, "2030-02-02", False)
                self.assertEqual(state[self.href], {"etag": "", "gcal": [{"id": self.event_id, "date": "2030-02-02",
                                                                        "syncKey": key}]})
                self.assertEqual(pending[self.href]["reason"], sync.REUSED_INSERT_REVIEW)
                self.rpc.call.reset_mock()
                with self.mock_delta(state=state, tags={self.href: "even-newer"}, pending=pending):
                    self.assertEqual(self.run_delta()["pending"], 1)
                self.rpc.call.assert_not_called()
                self.assertEqual(state[self.href]["etag"], "")

    def test_insert_without_explicit_freshness_cannot_advance_etag(self):
        empty = {"complete": True, "events": []}
        self.rpc.call.side_effect = [empty, {"event": {"id": self.event_id}}]
        state = {}
        with self.mock_delta(state=state), self.assertRaisesRegex(sync.GoogleUpdateError, "newly created"):
            self.run_delta()
        self.assertNotIn(self.href, state)

    def test_new_single_and_master_save_the_same_key_used_to_insert(self):
        for series in (False, True):
            with self.subTest(series=series):
                ev = self.source() | {"rrule": "FREQ=DAILY;COUNT=2" if series else None}
                empty = {"complete": True, "events": []}
                self.rpc.call.reset_mock()
                self.rpc.call.side_effect = [empty] * (3 if series else 1) + [
                    {"event": {"id": self.event_id}, "reused": False}]
                with self.mock_delta(state={}, source=ev) as mocks:
                    self.assertEqual(self.run_delta()["added"], 1)
                row = mocks["save_current_state"].call_args.args[0][self.href]["gcal"][0]
                sent_key = self.rpc.call.call_args.args[1]["syncKey"]
                self.assertEqual(row["syncKey"], sent_key)
                self.assertEqual(sent_key, sync.sync_key(ev, "2030-02-02", series))
                self.assertEqual(bool(row.get("recurring")), series)

    def test_incomplete_window_aborts_without_inserting_or_saving(self):
        ev = self.source() | {"rrule": "FREQ=DAILY;COUNT=2"}
        self.rpc.call.side_effect = [{"complete": True, "events": []}, {"complete": False, "events": []}]
        with self.mock_delta(state={}, source=ev) as mocks, self.assertRaisesRegex(sync.GoogleUpdateError, "incomplete"):
            self.run_delta()
        self.assertEqual([c.args[0] for c in self.rpc.call.call_args_list], ["findBySyncKey", "listWindow"])
        mocks["save_current_state"].assert_called_once_with({}, {}, self.href)  # rotation only

    def test_invalid_recurrence_is_not_silently_inserted_as_single_event(self):
        ev = self.source() | {"rrule": "FREQ=UNKNOWN"}
        self.rpc.call.return_value = {"complete": True, "events": []}
        with self.mock_delta(state={}, source=ev) as mocks, self.assertRaisesRegex(sync.GoogleUpdateError, "expand"):
            self.run_delta()
        self.assertEqual([c.args[0] for c in self.rpc.call.call_args_list], ["findBySyncKey"])
        mocks["save_current_state"].assert_called_once_with({}, {}, self.href)  # rotation only

    def test_bounded_scan_applies_work_then_rotates_past_failed_href(self):
        hrefs = [f"/calendar/1234/batch{i}.ics" for i in range(5)]
        state = {self.href: self.rec}
        tags = {self.href: "old", **dict.fromkeys(hrefs, "new")}

        def respond(op, args):
            if op == "findBySyncKey":
                return {"complete": True, "events": []}
            self.assertEqual(op, "insert")
            return {"event": {"id": args["syncKey"][:24]}, "reused": False}

        self.rpc.call.side_effect = respond
        with patch.object(sync, "MAX_CHANGED_HREFS", 2), patch.object(sync, "log"):
            with self.mock_delta(state=state, tags=tags) as mocks:
                mocks["get_ics"].side_effect = [OSError("synthetic acquisition failure"), "synthetic"]
                mocks["parse_ics"].side_effect = lambda href, _: ([self.source() | {"href": href}], [])
                first = self.run_delta()
                cursor = mocks["save_current_state"].call_args.args[2]
            self.assertEqual((first["added"], first["errors"], first["deferred"]), (1, 1, 3))
            self.assertEqual(set(state), {self.href, hrefs[1]})
            self.assertEqual(cursor, hrefs[1])
            with self.mock_delta(state=state, tags=tags, scan_after=cursor) as mocks:
                mocks["parse_ics"].side_effect = lambda href, _: ([self.source() | {"href": href}], [])
                second = self.run_delta()
                self.assertEqual(mocks["get_ics"].call_args_list, [call(hrefs[2]), call(hrefs[3])])
            self.assertEqual((second["added"], second["errors"], second["deferred"]), (2, 0, 2))
            self.assertEqual(set(state), {self.href, *hrefs[1:4]})

    def test_soft_acquisition_budget_still_applies_items_already_downloaded(self):
        other = "/calendar/1234/other.ics"
        state = {}
        tags = {self.href: "new", other: "new"}
        self.rpc.call.side_effect = [{"complete": True, "events": []},
                                     {"event": {"id": self.event_id}, "reused": False}]
        with (self.mock_delta(state=state, tags=tags) as mocks,
              patch.object(sync.time, "monotonic", side_effect=[0, sync.ACQUIRE_BUDGET_SECONDS + 1])):
            report = self.run_delta()
        mocks["get_ics"].assert_called_once_with(self.href)
        self.assertEqual((report["added"], report["deferred"]), (1, 1))
        self.assertEqual(state[self.href]["etag"], "new")
        self.assertNotIn(other, state)

    def test_scan_batches_cannot_split_six_cancellations_under_the_delete_cap(self):
        hrefs = [f"/calendar/1234/cancel{i}.ics" for i in range(6)]
        state = {href: {"etag": "old", "gcal": [{"id": f"cancel{i}", "date": "2030-02-01",
                   "syncKey": f"{i:064x}"}]} for i, href in enumerate(hrefs)}
        tags = dict.fromkeys(hrefs, "new")
        source = self.source() | {"status": "CANCELLED"}
        with patch.object(sync, "MAX_CHANGED_HREFS", 3), self.mock_delta(state=state, tags=tags, source=source) as mocks:
            first = self.run_delta()
            cursor = mocks["save_current_state"].call_args.args[2]
        self.assertEqual((first["deleted"], first["deferred"]), (0, 6))
        self.assertTrue(all(rec["etag"] == "old" for rec in state.values()))
        self.rpc.call.assert_not_called()
        pending = {}
        with self.mock_delta(state=state, tags=tags, source=source, pending=pending, scan_after=cursor):
            report = self.run_delta()
        self.assertEqual((report["deleted"], report["pending"], report["deferred"]), (0, 6, 0))
        self.assertEqual({entry["reason"] for entry in pending.values()}, {"over-cap"})
        self.rpc.call.assert_not_called()

    def test_duplicate_start_uses_shanghai_day_instead_of_rfc3339_prefix(self):
        ev = self.source() | {"rrule": "FREQ=DAILY;COUNT=2"}
        self.rpc.call.side_effect = [{"complete": True, "events": []}, {"complete": True, "events": [
            {"id": "other1", "start": {"dateTime": "2030-02-01T18:00:00Z"}, "summary": ev["summary"]},
            {"id": "other2", "start": {"dateTime": "2030-02-02T18:00:00Z"}, "summary": ev["summary"]}]}]
        state = {}
        with self.mock_delta(state=state, source=ev):
            self.assertEqual(self.run_delta()["added"], 0)
        self.assertEqual(state[self.href]["gcal"], [])
        self.assertEqual([c.args[0] for c in self.rpc.call.call_args_list], ["findBySyncKey", "listWindow"])

    def ical_with_duration(self, fields):
        return ("BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:-//Synthetic//Test//EN\r\nBEGIN:VEVENT\r\n"
                "UID:synthetic-duration\r\n" + fields + "END:VEVENT\r\nEND:VCALENDAR\r\n").encode()

    def test_valid_ical_duration_computes_timed_and_multiday_exclusive_end(self):
        for fields, expected in (("DTSTART:20300202T090000Z\r\nDURATION:PT1H30M\r\n",
                                  {"dateTime": "2030-02-02T10:30:00+00:00", "timeZone": "Asia/Shanghai"}),
                                 ("DTSTART;VALUE=DATE:20300202\r\nDURATION:P3D\r\n", {"date": "2030-02-05"})):
            with self.subTest(fields=fields):
                base, override = sync.parse_ics(self.href, self.ical_with_duration(fields))
                self.assertFalse(override)
                body, _ = sync.gcal_body(base[0])
                self.assertEqual(body["end"], expected)

    def test_invalid_ical_duration_is_rejected_and_not_parsed_as_an_instant(self):
        all_day = "DTSTART;VALUE=DATE:20300202\r\n"
        for fields in (all_day + "DURATION:-P1D\r\n", all_day + "DURATION:P0D\r\n",
                       all_day + "DURATION:PT1H\r\n", all_day + "DURATION:not-a-duration\r\n",
                       all_day + "DURATION:20300203\r\n", all_day + "DURATION:P1D\r\nDURATION:P2D\r\n",
                       all_day + "DTEND;VALUE=DATE:20300203\r\nDURATION:P1D\r\n", "DURATION:P1D\r\n"):
            with self.subTest(fields=fields), self.assertRaises(ValueError):
                sync.parse_ics(self.href, self.ical_with_duration(fields))

    def test_parse_ical_separates_cancelled_override_from_all_day_master(self):
        source = (b"BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:-//Synthetic//Offline Test//EN\r\n"
                  b"BEGIN:VEVENT\r\nUID:synth-123\r\nDTSTART;VALUE=DATE:20300202\r\nDTEND;VALUE=DATE:20300204\r\n"
                  b"RRULE:FREQ=WEEKLY;COUNT=3\r\nSUMMARY:Synthetic series\r\nEND:VEVENT\r\n"
                  b"BEGIN:VEVENT\r\nUID:synth-123\r\nRECURRENCE-ID;VALUE=DATE:20300209\r\n"
                  b"STATUS:CANCELLED\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n")
        base, overrides = sync.parse_ics(self.href, source)
        self.assertEqual(len(base), 1)
        self.assertEqual(len(overrides), 1)
        body, _ = sync.gcal_body(base[0], as_rule=True)
        self.assertEqual(body["start"], {"date": "2030-02-02"})
        self.assertEqual(body["end"], {"date": "2030-02-04"})
        self.assertEqual(body["recurrence"], ["RRULE:FREQ=WEEKLY;COUNT=3"])
        self.assertEqual(overrides[0]["recurrence_id"], "2030-02-09")
        self.assertEqual(overrides[0]["status"], "CANCELLED")

    def test_legacy_and_versioned_state_keep_same_mapping(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            state_path = root / "state.json"
            legacy_pending = root / "review.json"
            pending = {self.href: {"href": self.href, "reason": "over-cap"}}
            with patch.multiple(sync, HIDDEN=root, SYNCED=state_path, LEGACY_PENDING=legacy_pending):
                state_path.write_text(json.dumps({self.href: "etag"}), encoding="utf-8")
                legacy_pending.write_text(json.dumps(list(pending.values())), encoding="utf-8")
                state_path.chmod(0o600)
                legacy_pending.chmod(0o600)
                state, review, cursor = sync.load_current_state()
                self.assertEqual(state, {self.href: {"etag": "etag", "gcal": []}})
                self.assertEqual(review, pending)
                self.assertIsNone(cursor)
                sync.save_current_state(state, review, self.href)
                self.assertEqual(json.loads(state_path.read_bytes()), {
                    "version": 1, "events": state, "pending": review, "scanAfter": self.href})
                self.assertEqual(sync.load_current_state(), (state, review, self.href))

    def test_multistatus_rejects_member_with_failed_or_missing_etag(self):
        good = f'<d:response><d:href>{self.href}</d:href><d:propstat><d:prop><d:getetag>&quot;abc&quot;'
        good += '</d:getetag></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>'
        root = '<d:multistatus xmlns:d="DAV:">{}</d:multistatus>'
        self.assertEqual(sync.dav_listing(root.format(good)), {self.href: '"abc"'})
        missing = '<d:response><d:href>/calendar/1234/other.ics</d:href><d:status>HTTP/1.1 404 Not Found</d:status></d:response>'
        for rows in (good + missing, good + good, good.replace(self.href, '/calendar/1234/%2e%2e%2fescape.ics')):
            with self.subTest(rows=rows), self.assertRaises(ValueError):
                sync.dav_listing(root.format(rows))


if __name__ == "__main__":
    unittest.main()
