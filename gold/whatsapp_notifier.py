"""Gold → WhatsApp via a private local Unix socket. The bot chooses the recipient."""
import asyncio
import logging
import os
from pathlib import Path
import re
import time
from datetime import datetime
from typing import Optional

import httpx
from dotenv import dotenv_values

ROOT_DIR = Path(__file__).resolve().parent
GOLD_SOCKET = os.getenv("GOLD_SOCKET") or dotenv_values(ROOT_DIR.parent / ".env").get("GOLD_SOCKET") or ""
GLOBAL_LINKS_FILE = ROOT_DIR / "grabbed_links.txt"
REFERRAL_RE = re.compile(
    r"(?:https?://)?claude[.,\[\]\s]*ai/referral/([a-zA-Z0-9_-]{8,32})(?![a-zA-Z0-9_-])",
    re.IGNORECASE,
)
log = logging.getLogger("gold.whatsapp")
logging.getLogger("httpx").setLevel(logging.WARNING)
_client = None


def normalize_referral_url(raw_url: str) -> Optional[str]:
    match = REFERRAL_RE.search(raw_url or "")
    return f"https://claude.ai/referral/{match.group(1)}" if match else None


def confirmed_links():
    # Legacy NOTIFIED entries were written before send, so only trust WA ACKs.
    if GLOBAL_LINKS_FILE.exists():
        with GLOBAL_LINKS_FILE.open(encoding="utf-8", errors="replace") as history:
            for line in history:
                if "[WA_ACK]" in line:
                    url = normalize_referral_url(line)
                    if url:
                        yield url


def client():
    global _client
    if _client is None or _client.is_closed:
        socket = GOLD_SOCKET
        if not os.path.isabs(socket):
            raise ValueError("Isi GOLD_SOCKET dengan path absolut socket bot.")
        _client = httpx.AsyncClient(
            base_url="http://localhost",
            transport=httpx.AsyncHTTPTransport(uds=socket, limits=httpx.Limits(
                max_connections=8, max_keepalive_connections=4, keepalive_expiry=60,
            )),
            timeout=httpx.Timeout(20, connect=1),
            trust_env=False,
        )
    return _client


async def close_client():
    global _client
    current, _client = _client, None
    if current is not None:
        await current.aclose()


def health_message(status):
    return {
        "offline": "WhatsApp Bot 2 belum terhubung. Tunggu koneksi bot.",
        "group_unavailable": "Info AI di Muhayara Corp belum terverifikasi. Periksa keanggotaan dan konfigurasi grup.",
        "timeout": "Bot 2 belum merespons. Coba lagi setelah koneksi pulih.",
    }.get(status, "Socket bot tidak merespons dengan benar. Periksa Bot 2 dan GOLD_SOCKET.")


async def warm_whatsapp_connection():
    try:
        async with asyncio.timeout(6):
            response = await client().get("/health")
            response.raise_for_status()
            status = response.json()["status"]
            if status in ("ready", "offline", "group_unavailable"):
                return status
    except (TimeoutError, httpx.TimeoutException):
        return "timeout"
    except (httpx.HTTPError, ValueError, KeyError, TypeError):
        pass
    return "unavailable"


async def reconnect_after_sleep():
    await close_client()
    delay = 2
    while (status := await warm_whatsapp_connection()) != "ready":
        log.warning("%s Pemeriksaan ulang dalam %d detik.", health_message(status), delay)
        await asyncio.sleep(delay)
        delay = min(30, delay * 2)
    log.info("WhatsApp dan grup siap setelah laptop aktif kembali.")


async def send_whatsapp_status_notice(notice: str) -> bool:
    try:
        response = await client().post("/notify", json={"notice": notice})
        return response.json()["status"] == "notified"
    except (httpx.HTTPError, ValueError, KeyError):
        return False


async def _send_batch(urls: list[str]) -> list[str]:
    codes = [url.rsplit("/", 1)[1] for url in urls]
    try:
        response = await client().post("/notify", json={"codes": codes})
        statuses = response.json()["statuses"]
        if isinstance(statuses, list) and len(statuses) == len(urls):
            return statuses
    except (httpx.HTTPError, ValueError, KeyError, TypeError):
        pass
    return ["send_failed"] * len(urls)


async def dispatch_referrals(urls) -> dict[str, str]:
    """Send one scan immediately, with at most ten distinct links per message."""
    unique = list(dict.fromkeys(url for url in urls if normalize_referral_url(url) == url and url))
    results = {}
    for start in range(0, len(unique), 10):
        batch = unique[start:start + 10]
        started = time.perf_counter()
        statuses = await _send_batch(batch)
        result = dict(zip(batch, statuses))
        # A timeout may hide a successful send. Only retry a definite refusal.
        refused = [url for url in batch if result[url] == "unavailable"]
        if refused:
            await asyncio.sleep(1)
            result.update(zip(refused, await _send_batch(refused)))
        elapsed = (time.perf_counter() - started) * 1000
        accepted = [url for url in batch if result[url] == "notified"]
        if accepted:
            log.info("WhatsApp ACK untuk %d tautan dalam %.1f ms", len(accepted), elapsed)
            try:
                with GLOBAL_LINKS_FILE.open("a", encoding="utf-8") as history:
                    for url in accepted:
                        history.write(f"[{datetime.now():%Y-%m-%d %H:%M:%S}] [NOTIFIED] [WA_ACK] {url}\n")
            except OSError:
                log.warning("ACK diterima, tetapi riwayat lokal gagal ditulis.")
        results.update(result)
    return results


async def show_preview():
    try:
        async with asyncio.timeout(4):
            response = await client().get("/preview")
            response.raise_for_status()
            text = response.json()["text"]
            if text == "*Referral Claude*\nhttps://claude.ai/referral/GoldTest_1234":
                print("Pratinjau lokal • Muhayara Corp / Info AI")
                print(text)
                return True
    except (TimeoutError, httpx.HTTPError, ValueError, KeyError, TypeError):
        pass
    print("[GAGAL] Pratinjau lokal tidak tersedia atau formatnya tidak sesuai.")
    return False


if __name__ == "__main__":
    from preflight import launch, SOURCES
    raise SystemExit(launch(list(SOURCES), preview=True))
