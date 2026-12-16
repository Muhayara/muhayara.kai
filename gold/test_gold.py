"""Offline regression tests. Run from the repo root with gold/.venv/bin/python gold/test_gold.py."""
import asyncio
from contextlib import redirect_stdout
import io
import socket
import threading
import httpx
import preflight
import json
import time
import logging
from pathlib import Path
import runpy
import sys
import tempfile
import unittest
from unittest.mock import AsyncMock, Mock, patch

import whatsapp_notifier as notifier
from polling import PollSchedule, retry_seconds


class PreflightTest(unittest.TestCase):
    def setUp(self):
        self.root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.sources = {}
        for name in ("threads", "bluesky"):
            directory = self.root / name
            directory.mkdir()
            self.sources[name] = directory / "worker.py"
        self.enterContext(patch.object(preflight, "SOURCES", self.sources))
        self.enterContext(patch.object(notifier, "GOLD_SOCKET", str(self.root / "notify.sock")))
        self.output = self.enterContext(redirect_stdout(io.StringIO()))

    def test_preview_uses_only_get_and_rejects_an_invalid_destination_or_preview(self):
        requests = []
        health = "ready"
        text = "*Referral Claude*\nhttps://claude.ai/referral/GoldTest_1234"

        def handle(request):
            requests.append((request.method, request.url.path))
            data = {"status": health} if request.url.path == "/health" else {"text": text}
            return httpx.Response(200, json=data)

        def client():
            return httpx.AsyncClient(base_url="http://localhost", transport=httpx.MockTransport(handle))

        with patch.object(preflight, "socket_problem", return_value=None), \
                patch.object(notifier, "client", side_effect=client), \
                patch.object(preflight, "supervise") as start:
            self.assertEqual(preflight.launch(["bluesky"], preview=True), 0)
            self.assertEqual(requests, [("GET", "/health"), ("GET", "/preview")])
            text = "unexpected preview"
            self.assertEqual(preflight.launch(["bluesky"], preview=True), 1)
            self.assertNotIn(text, self.output.getvalue())
            for health in ["offline", "group_unavailable", None, "invalid"]:
                requests.clear()
                self.assertEqual(preflight.launch(["bluesky"]), 1)
                self.assertEqual(requests, [("GET", "/health")])
            start.assert_not_called()

    def test_socket_must_be_private_and_not_a_file(self):
        endpoint = Path(notifier.GOLD_SOCKET)
        self.assertIn("belum tersedia", preflight.socket_problem())
        endpoint.touch(mode=0o600)
        self.assertIn("0700", preflight.socket_problem())
        endpoint.unlink()
        with socket.socket(socket.AF_UNIX) as sock:
            sock.bind(str(endpoint))
            endpoint.chmod(0o600)
            self.assertIsNone(preflight.socket_problem())
            self.root.chmod(0o755)
            self.assertIsNotNone(preflight.socket_problem())

    def test_profile_and_concurrent_start_are_checked_only_for_selected_sources(self):
        profile = self.root / "profile"
        with patch("threads.browser_session.monitor_profile", return_value=profile), \
                patch.object(preflight, "check_bridge", AsyncMock(return_value=True)), \
                patch.object(preflight, "supervise", return_value=0) as start:
            self.assertEqual(preflight.launch(["threads"]), 1)
            (profile / "Default").mkdir(parents=True)
            lock = profile / "SingletonLock"
            lock.symlink_to("missing-target")
            self.assertEqual(preflight.launch(["threads", "bluesky"]), 1)
            self.assertTrue(lock.is_symlink())
            start.assert_not_called()
            self.assertEqual(preflight.launch(["bluesky"]), 0)
            lock.unlink()
            with preflight.source_lock(self.sources["threads"]):
                self.assertEqual(preflight.launch(["threads", "bluesky"]), 1)
                self.assertEqual(preflight.launch(["bluesky"]), 0)
            self.assertEqual(preflight.launch(["threads", "bluesky"]), 0)
            self.assertEqual(start.call_count, 3)

    def test_ctrl_c_stops_both_workers_and_releases_the_locks(self):
        for script in self.sources.values():
            script.write_text("""
import signal
from pathlib import Path
root = Path(__file__).parent
try:
    (root / "started").touch()
    signal.pause()
except KeyboardInterrupt:
    (root / "stopped").touch()
""")
        def interrupt_when_started(_):
            for _ in range(250):
                if all((p.parent / "started").exists() for p in self.sources.values()):
                    raise KeyboardInterrupt
                threading.Event().wait(0.01)
            self.fail("workers did not start")

        with patch.object(preflight, "profile_problem", return_value=None), \
                patch.object(preflight, "check_bridge", AsyncMock(return_value=True)), \
                patch.object(preflight, "time", Mock(sleep=interrupt_when_started, monotonic=time.monotonic)):
            with self.assertRaises(KeyboardInterrupt):
                preflight.launch(["threads", "bluesky"])
        for script in self.sources.values():
            with preflight.source_lock(script):
                self.assertTrue((script.parent / "stopped").exists())

    def test_wake_rechecks_until_ready_and_does_not_send(self):
        with patch.object(PollSchedule, "_sleep_offset", side_effect=[1, 1, 301, 301]):
            schedule = PollSchedule(3)
            self.assertFalse(schedule.resumed())
            self.assertTrue(schedule.resumed())
            self.assertFalse(schedule.resumed())
        health = AsyncMock(side_effect=["offline", "group_unavailable", "ready"])
        with patch.object(notifier, "warm_whatsapp_connection", health), \
                patch.object(notifier, "close_client", AsyncMock()) as close, \
                patch.object(notifier, "client") as client, patch.object(asyncio, "sleep", AsyncMock()) as wait:
            asyncio.run(notifier.reconnect_after_sleep())
            close.assert_awaited_once()
            self.assertEqual(health.await_count, 3)
            self.assertEqual([item.args[0] for item in wait.await_args_list], [2, 4])
            client.assert_not_called()


class ScheduleTest(unittest.TestCase):
    def test_scan_duration_and_backoff(self):
        schedule = PollSchedule(3)
        with patch("polling.random.uniform", return_value=0), patch("polling.time.monotonic", return_value=10):
            self.assertEqual(schedule.delay(9), 2)
            self.assertEqual(schedule.delay(4), 0.5)
            self.assertEqual(schedule.delay(9, failed=True), 6)
            self.assertEqual(schedule.delay(9, failed=True), 12)
            self.assertEqual(schedule.delay(9), 2)
            self.assertEqual(schedule.failures, 0)
            schedule.pause(180)
            schedule.pause(30)
            self.assertEqual(schedule.delay(9), 180)

    def test_retry_after(self):
        self.assertEqual(retry_seconds("600"), 600)
        self.assertEqual(retry_seconds("invalid"), 30)
        with patch("polling.time.time", return_value=0):
            self.assertEqual(retry_seconds("Thu, 01 Jan 1970 00:02:00 GMT"), 120)


class LoginTest(unittest.IsolatedAsyncioTestCase):
    async def test_verified_profile_and_login_redirect(self):
        root = Path(__file__).resolve().parent / "threads"
        with patch.object(sys, "path", [str(root), *sys.path]), patch.dict(sys.modules), tempfile.TemporaryDirectory() as tmp:
            sys.modules.pop("config", None)
            import browser_session as browser
            marker = Path(tmp) / ".verified"
            with patch.object(browser, "VERIFIED", marker), patch.object(browser, "BRAVE", "brave"):
                self.assertEqual(browser.monitor_profile(), browser.CHROMIUM_PROFILE)
                marker.touch()
                self.assertEqual(browser.monitor_profile(), browser.BRAVE_PROFILE)
                page = Mock(url="https://www.threads.com/login")
                page.goto = AsyncMock(return_value=Mock(ok=True))
                wait = AsyncMock()
                page.locator.return_value.first.wait_for = wait
                self.assertFalse(await browser.verify_login(page))
                page.url = "https://www.threads.com/"
                self.assertTrue(await browser.verify_login(page))
                selectors = page.locator.call_args.args[0].split(", ")
                self.assertIn('a[href="/messages/"]:visible', selectors)
                self.assertTrue(all(s.endswith(":visible") for s in selectors))
                wait.side_effect = browser.BrowserTimeout("missing navigation")
                self.assertFalse(await browser.verify_login(page))


class GoldTest(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.history = Path(tmp.name) / "history.txt"
        self.enterContext(patch.object(notifier, "GLOBAL_LINKS_FILE", self.history))
        self.urls = [f"https://claude.ai/referral/GoldTest_{n:04}" for n in range(12)]

    async def test_batch_limit_retry_and_history(self):
        send = AsyncMock(side_effect=[
            ["notified"] * 8 + ["duplicate", "send_failed"],
            ["unavailable", "notified"],
            ["notified"],
        ])
        with patch.object(notifier, "_send_batch", send), patch.object(asyncio, "sleep", AsyncMock()):
            await notifier.dispatch_referrals(self.urls + self.urls + ["https://example.org"])
        self.assertEqual([c.args[0] for c in send.await_args_list],
                         [self.urls[:10], self.urls[10:], [self.urls[10]]])
        self.assertEqual(list(notifier.confirmed_links()), self.urls[:8] + self.urls[10:])

    async def test_recent_search_html_and_fallback(self):
        path = Path(__file__).parent / "threads" / "threads_grabber.py"
        with patch.object(sys, "path", [str(path.parent), *sys.path]), patch.dict(sys.modules), \
                patch.object(logging, "FileHandler", return_value=logging.NullHandler()):
            sys.modules.pop("config", None)
            mod = runpy.run_path(str(path))
            scan = mod["scan_search_response"]
            observer = AsyncMock()
            scan.__globals__["process_discovered_items"] = observer
            query = mod["SEARCH_QUERIES"][0]
            url = "https://www.threads.com/search?q=" + mod["quote"](query, safe="") + "&serp_type=recent"
            now = time.time()
            posts = [{"taken_at": now - delay, "caption": {"text": link}}
                     for link, delay in zip(self.urls, [0, 3600, 0, 0])]
            posts[0]["quoted_post"] = posts[2]
            cards = [{"post": post} for post in posts[:2]]
            edge = {"node": {"thread": {"thread_items": cards}}}
            data = {"searchResults": {"edges": [edge]}, "suggested": posts[3]}
            def html():
                return b'<script nonce="abc" type="application/json">' + json.dumps([data]).encode() + b'</script>'
            response = Mock(url=url, status=200, headers={"content-type": "text/html; charset=utf-8"},
                            body=AsyncMock(return_value=html()))
            for wrong in [url.replace("recent", "top"), url.replace("www.threads.com", "example.org"),
                          url.replace("/search", "/login"), url.replace("q=", "q=other")]:
                response.url = wrong
                self.assertEqual(await scan(response, query), 0)
            response.body.assert_not_awaited()
            response.url = url
            self.assertEqual(await scan(response, query), 2)
            observer.assert_awaited_once()
            self.assertEqual(list(observer.await_args.args[0]), self.urls[:1])
            observer.reset_mock()
            posts[0]["taken_at"] = now - 3600
            response.body.return_value = html()
            self.assertEqual(await scan(response, query), 2)
            cards.append({"post": {}})
            for invalid in [html(), b"<html></html>", b'<script type="application/json">{"searchResults": "taken_at"</script>']:
                response.body.return_value = invalid
                self.assertEqual(await scan(response, query), 0)
            response.body.side_effect = asyncio.TimeoutError()
            self.assertEqual(await scan(response, query), 0)
            observer.assert_not_awaited()

    async def test_threads_early_response_and_dom_share_one_delivery(self):
        path = Path(__file__).parent / "threads" / "threads_grabber.py"
        with patch.object(sys, "path", [str(path.parent), *sys.path]), patch.dict(sys.modules), \
                patch.object(logging, "FileHandler", return_value=logging.NullHandler()):
            sys.modules.pop("config", None)
            mod = runpy.run_path(str(path))
            process = mod["process_discovered_items"]
            state = process.__globals__
            state["LINKS_FILE"] = self.history.with_name("source.txt")
            state["play_alert"] = lambda: None
            page = Mock(url="https://www.threads.com/search?q=https%3A%2F%2Fclaude.ai%2Freferral&serp_type=recent")
            schedule = PollSchedule(3)
            mod["attach_response_sniffer"](page, schedule)
            handler = page.on.call_args.args[1]
            await handler(Mock(url="https://www.threads.com/api/graphql", status=429,
                               headers={"retry-after": "240"}))
            self.assertGreater(schedule.blocked_until - time.monotonic(), 238)
            now = time.time()
            body = json.dumps({"posts": [
                {"taken_at": now, "caption": {"text": self.urls[0]},
                 "quoted_post": {"taken_at": now, "caption": {"text": self.urls[1]}}},
                {"taken_at": now - 7200, "caption": {"text": self.urls[2]}},
            ]})
            response = Mock(url="https://www.threads.com/api/graphql", status=200,
                            headers={"content-type": "application/json"}, text=AsyncMock(return_value=body))
            page.eval_on_selector_all = AsyncMock(return_value=[body])
            initial = await mod["extract_initial_items"](page)
            self.assertEqual(list(initial), self.urls[:1])
            entered, release = asyncio.Event(), asyncio.Event()

            async def send(batch):
                entered.set()
                await release.wait()
                return ["notified"]

            with patch.object(notifier, "_send_batch", AsyncMock(side_effect=send)) as sender:
                first = asyncio.create_task(handler(response))
                try:
                    await asyncio.wait_for(entered.wait(), 1)
                    await asyncio.wait_for(process(initial, "demo"), 1)
                    self.assertFalse(state["seen_referral_urls"])
                finally:
                    release.set()
                    await first
                await process(initial, "demo")
                sender.assert_awaited_once_with(self.urls[:1])
                self.assertEqual(state["seen_referral_urls"], set(self.urls[:1]))
                self.assertFalse(state["pending_urls"])

    async def test_sources(self):
        root = Path(__file__).resolve().parent
        for script in ("threads/threads_grabber.py", "bluesky/bluesky_grabber.py"):
            path = root / script
            with self.subTest(script=script), patch.object(sys, "path", [str(path.parent), *sys.path]), \
                    patch.dict(sys.modules), patch.object(logging, "FileHandler", return_value=logging.NullHandler()):
                sys.modules.pop("config", None)
                module = runpy.run_path(str(path))
                fn = module["process_discovered_items"]
                state = fn.__globals__
                state["LINKS_FILE"] = self.history.with_name("source.txt")
                state["play_alert"] = lambda: None
                urls = self.urls[:3]
                if script.startswith("threads/"):
                    args = [dict.fromkeys(module["decode_candidate_codes"](" ".join(urls)), {}), "demo"]
                else:
                    post = {"record": {"text": " ".join(urls)}}
                    args = [dict.fromkeys(module["extract_referral_urls_from_post"](post), {})]
                with patch.object(notifier, "_send_batch", AsyncMock(side_effect=[
                    ["send_failed"] * 3, ["notified"] * 3
                ])) as sender:
                    await fn(*args)
                    self.assertFalse(state["seen_referral_urls"])
                    await fn(*args)
                    self.assertEqual(state["seen_referral_urls"], set(urls))
                    self.assertEqual([c.args[0] for c in sender.await_args_list], [urls, urls])


if __name__ == "__main__":
    unittest.main()
