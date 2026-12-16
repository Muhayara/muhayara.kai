"""Login and monitoring share a dedicated profile, never the user's default one."""
from pathlib import Path
import shutil
from urllib.parse import urlparse

from playwright.async_api import TimeoutError as BrowserTimeout
if __package__:
    from .config import THREADS_BROWSER_DATA
else:
    from config import THREADS_BROWSER_DATA

CHROMIUM_PROFILE = Path(THREADS_BROWSER_DATA)
BRAVE_PROFILE = CHROMIUM_PROFILE.with_name("threads_brave_browser_data")
BRAVE = shutil.which("brave") or shutil.which("brave-browser")
VERIFIED = BRAVE_PROFILE / ".gold-verified"


def monitor_profile():
    if VERIFIED.is_file():
        if not BRAVE:
            raise RuntimeError("Brave tidak tersedia untuk profil Threads yang telah ditautkan.")
        return BRAVE_PROFILE
    return CHROMIUM_PROFILE


async def open_profile(playwright, profile, headless=True):
    options = {}
    if profile == BRAVE_PROFILE:
        if not BRAVE:
            raise RuntimeError("Brave tidak tersedia.")
        # Match the system keyring used by the interactive browser.
        options = dict(executable_path=BRAVE, ignore_default_args=[
            "--password-store=basic", "--use-mock-keychain",
        ])
    return await playwright.chromium.launch_persistent_context(
        user_data_dir=str(profile), headless=headless,
        viewport={"width": 1280, "height": 900}, **options,
    )


async def verify_login(page):
    response = await page.goto("https://www.threads.com/", wait_until="domcontentloaded", timeout=30000)
    if not response or not response.ok:
        return False
    # Require a signed-in navigation control. The public feed also shows posts.
    # Threads renders hidden navigation copies and may append a trailing slash.
    selectors = [
        f'a[href="/{route}{suffix}"]:visible'
        for route in ("activity", "messages", "settings", "saved", "insights")
        for suffix in ("", "/")
    ]
    controls = page.locator(", ".join(selectors))
    try:
        await controls.first.wait_for(state="visible", timeout=10000)
    except BrowserTimeout:
        return False
    location = urlparse(page.url)
    return (location.scheme == "https" and location.hostname in ("threads.com", "www.threads.com")
            and not location.path.startswith(("/login", "/challenge", "/checkpoint")))
