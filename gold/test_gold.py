"""Offline regression tests. Run from the repo root with gold/.venv/bin/python gold/test_gold.py."""
import asyncio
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
