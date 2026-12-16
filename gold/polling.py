"""Non-overlapping scans, measured from start to start."""
import asyncio
import random
import time
from email.utils import parsedate_to_datetime


def retry_seconds(header, minimum=30):
    try:
        seconds = int(header)
    except (TypeError, ValueError):
        try:
            seconds = parsedate_to_datetime(header).timestamp() - time.time() if header else 0
        except (ValueError, TypeError, OverflowError):
            seconds = 0
    return max(minimum, seconds)


class PollSchedule:
    def __init__(self, interval):
        self.interval = interval
        self.failures = 0
        self.blocked_until = 0

        self.sleep_offset = self._sleep_offset()

    @staticmethod
    def _sleep_offset():
        # Linux CLOCK_BOOTTIME includes suspend, monotonic time does not.
        return time.clock_gettime(time.CLOCK_BOOTTIME) - time.monotonic()

    def resumed(self):
        previous = self.sleep_offset
        self.sleep_offset = self._sleep_offset()
        return self.sleep_offset - previous > 1

    def pause(self, seconds):
        self.blocked_until = max(self.blocked_until, time.monotonic() + seconds)

    async def wait(self, started, failed=False):
        await asyncio.sleep(self.delay(started, failed))
        # A late API response can impose a cooldown while the page is idle.
        while (remaining := self.blocked_until - time.monotonic()) > 0:
            await asyncio.sleep(remaining)

    def delay(self, started, failed=False):
        now = time.monotonic()
        if failed or now < self.blocked_until:
            self.failures = min(6, self.failures + 1)
            return max(self.blocked_until - now, min(120, self.interval * 2 ** self.failures))
        self.failures = 0
        # Never issue a burst to catch up after a slow scan.
        return max(0.5, self.interval - (now - started)) + random.uniform(0, 0.3)
