"""
Bluesky Instant Referral Auto-Grabber (Tanpa Login)
=======================================================================
1. Memantau `api.bsky.app/xrpc/app.bsky.feed.searchPosts` (sort=latest) secara real-time.
2. Mengekstrak link referral Claude penuh dari rich-text `facets`, card `embed.external`, dan caption
   (mengabaikan quote-post dari postingan lama agar tidak false-positive).
3. Mengirim temuan langsung  ke HP lewat `WhatsApp Info AI` + anti-duplikat global.
"""

import os
import sys
import time
import asyncio
import logging
import platform
import threading
from datetime import datetime, timezone
from typing import Optional
import httpx

BASE_DIR = os.path.dirname(os.path.abspath(__file__))
ROOT_DIR = os.path.dirname(BASE_DIR)

if BASE_DIR not in sys.path:
    sys.path.insert(0, BASE_DIR)
if ROOT_DIR not in sys.path:
    sys.path.insert(0, ROOT_DIR)

from config import (
    SEARCH_QUERIES,
    MAX_POST_AGE_MINUTES,
    POLL_INTERVAL,
    AUTO_CLAIM,
    PLAY_SOUND,
    LINKS_FILE,
    LOG_FILE,
)
from polling import PollSchedule, retry_seconds
from preflight import run_worker
from whatsapp_notifier import (
    confirmed_links,
    REFERRAL_RE,
    normalize_referral_url,
    dispatch_referrals,
    warm_whatsapp_connection,
    health_message,
    reconnect_after_sleep,
    client,
    close_client,
)

if sys.platform == "win32":
    try:
        sys.stdout.reconfigure(encoding="utf-8", errors="replace")
        sys.stderr.reconfigure(encoding="utf-8", errors="replace")
    except Exception:
        pass

logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s [%(levelname)s] [Bluesky] %(message)s",
    datefmt="%H:%M:%S",
    handlers=[
        logging.FileHandler(LOG_FILE, encoding="utf-8"),
        logging.StreamHandler(sys.stdout),
    ],
)
log = logging.getLogger("bluesky")
logging.getLogger("httpx").setLevel(logging.WARNING)
logging.getLogger("httpcore").setLevel(logging.WARNING)


seen_referral_urls: set[str] = set()
stats = {
    "scans": 0,
    "referrals_found": 0,
    "notified": 0,
    "start_time": datetime.now(),
    "last_posts": 0,
    "last_top_age": "0 post",
}


def _beep_sound():
    if PLAY_SOUND and platform.system() == "Windows":
        try:
            import winsound

            for _ in range(4):
                winsound.Beep(1500, 140)
                winsound.Beep(2100, 220)
        except Exception:
            pass


def play_alert():
    if PLAY_SOUND and sys.platform == "win32":
        threading.Thread(target=_beep_sound, daemon=True).start()


def format_age_label(age_seconds: float) -> str:
    sec = max(0, int(age_seconds))
    if sec < 60:
        return f"{sec} detik lalu"
    mins = sec // 60
    if mins < 60:
        return f"{mins} menit lalu"
    hrs = mins // 60
    rem_m = mins % 60
    return f"{hrs} jam {rem_m} menit lalu" if rem_m else f"{hrs} jam lalu"


def format_top_age_short(age_seconds: Optional[float], post_count: int) -> str:
    if age_seconds is None:
        return "0 post" if post_count == 0 else "ada"
    sec = max(0, int(age_seconds))
    if sec < 60:
        return f"{sec}s"
    mins = sec // 60
    if mins < 60:
        return f"{mins}m"
    return f"{mins // 60}h"


def parse_bsky_timestamp(raw_ts: Optional[str], now_utc: datetime) -> Optional[float]:
    if not raw_ts or not isinstance(raw_ts, str):
        return None
    s = raw_ts.strip()
    if s.endswith("Z"):
        s = s[:-1] + "+00:00"
    try:
        dt = datetime.fromisoformat(s)
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=timezone.utc)
        return max(0.0, (now_utc - dt.astimezone(timezone.utc)).total_seconds())
    except Exception:
        return None


def at_uri_to_web_url(at_uri: str, handle: str) -> str:
    if not at_uri or not handle:
        return ""
    parts = at_uri.split("/")
    if len(parts) >= 5 and parts[-2] == "app.bsky.feed.post":
        return f"https://bsky.app/profile/{handle}/post/{parts[-1]}"
    return ""


def load_seen_links_from_disk():
    seen_referral_urls.update(confirmed_links())
    if seen_referral_urls:
        log.info(f"📂 Memuat {len(seen_referral_urls)} link riwayat dari disk (anti-duplikat aktif).")


def save_link_local(url: str, status: str, also_root: bool = False):
    ts = datetime.now().strftime("%Y-%m-%d %H:%M:%S")
    entry = f"[{ts}] [{status}] [Bluesky] {url}\n"
    try:
        with open(LINKS_FILE, "a", encoding="utf-8") as f:
            f.write(entry)
        if also_root:
            with open(os.path.join(ROOT_DIR, "grabbed_links.txt"), "a", encoding="utf-8") as f:
                f.write(entry)
    except Exception as e:
        log.error(f"Gagal simpan link lokal: {e}")


def extract_referral_urls_from_post(post: dict) -> list[str]:
    """Ambil URL referral penuh milik postingan ini (facets, external embed, dan teks non-truncated)."""
    found: list[str] = []
    record = post.get("record") or {}

    def _add_candidate(raw: str):
        clean = normalize_referral_url(raw)
        if clean and clean not in found:
            found.append(clean)

    # 1. Rich-text facets menyimpan URI asli penuh meskipun teks tampilan terpotong "..."
    for facet in record.get("facets") or []:
        if not isinstance(facet, dict):
            continue
        for feat in facet.get("features") or []:
            if not isinstance(feat, dict):
                continue
            uri = feat.get("uri")
            if isinstance(uri, str) and "claude" in uri.lower():
                _add_candidate(uri)

    # 2. Link card preview eksternal milik post (abaikan quote record untuk hindari post lama)
    embed_sources = [record.get("embed"), post.get("embed")]
    for emb in embed_sources:
        if not isinstance(emb, dict):
            continue
        for ext in (emb.get("external"), (emb.get("media") or {}).get("external") if isinstance(emb.get("media"), dict) else None):
            if isinstance(ext, dict):
                uri = ext.get("uri")
                if isinstance(uri, str) and "claude" in uri.lower():
                    _add_candidate(uri)

    # 3. Fallback teks post hanya jika kode tidak terpotong "..." / "…"
    raw_text = str(record.get("text") or "")
    if raw_text:
        for m in REFERRAL_RE.finditer(raw_text):
            trailing = raw_text[m.end():].lstrip()
            if trailing.startswith(("…", "...")):
                continue
            _add_candidate(m.group(0))

    return found


def extract_fresh_from_bsky_response(data: dict, now_utc: datetime, max_age_sec: float) -> tuple[dict[str, dict], str]:
    posts = (data or {}).get("posts") or []
    discovered: dict[str, dict] = {}
    top_age_sec: Optional[float] = None

    for post in posts:
        if not isinstance(post, dict):
            continue
        record = post.get("record") or {}
        age_sec = parse_bsky_timestamp(record.get("createdAt") or post.get("indexedAt"), now_utc)
        if age_sec is not None and (top_age_sec is None or age_sec < top_age_sec):
            top_age_sec = age_sec

        if age_sec is None or age_sec > max_age_sec:
            continue

        author_obj = post.get("author") or {}
        handle = str(author_obj.get("handle") or "").strip()
        disp = str(author_obj.get("displayName") or "").strip()
        if disp and handle and disp != handle:
            author_label = f"{disp} (@{handle})"
        elif handle:
            author_label = f"@{handle}"
        else:
            author_label = disp or "Pengguna Bluesky"

        post_url = at_uri_to_web_url(str(post.get("uri") or ""), handle)
        caption = str(record.get("text") or "").strip()
        meta = {
            "author": author_label,
            "age_seconds": age_sec if record.get("createdAt") else None,
            "post_url": post_url,
            "post_age": format_age_label(age_sec),
            "caption": caption,
        }

        for ref_url in extract_referral_urls_from_post(post):
            discovered.setdefault(ref_url, meta)

    top_age_str = format_top_age_short(top_age_sec, len(posts))
    return discovered, top_age_str


async def process_discovered_items(new_items: dict[str, dict]):
    stats["referrals_found"] += len(new_items)
    if not new_items:
        return
    for meta in new_items.values():
        if meta.get("age_seconds") is not None:
            log.info("Umur postingan saat ditemukan %.2f detik", meta["age_seconds"])
    play_alert()
    results = await dispatch_referrals(new_items) if AUTO_CLAIM else dict.fromkeys(new_items, "found")
    for url, status in results.items():
        if status in ("notified", "duplicate", "found"):
            seen_referral_urls.add(url)
        else:
            log.warning("Gagal mengirim referral (%s)", status)
        if status == "notified":
            stats["notified"] += 1
        save_link_local(url, status.upper(), also_root=not AUTO_CLAIM)


async def scan_once(client: httpx.AsyncClient, query: str) -> tuple[dict[str, dict], int, str, int]:
    resp = await client.post("/lookup", json={"bluesky": query})
    resp.raise_for_status()
    payload = resp.json()
    if payload.get("error") == 429:
        wait_s = retry_seconds(payload.get("retryAfter"))
        return {}, 0, "rate_limit", wait_s
    data = payload["data"]
    posts = data.get("posts") or []
    discovered, top_age = extract_fresh_from_bsky_response(
        data,
        datetime.now(timezone.utc),
        MAX_POST_AGE_MINUTES * 60,
    )
    return discovered, len(posts), top_age, 0


async def main():
    os.makedirs(BASE_DIR, exist_ok=True)
    load_seen_links_from_disk()
    status = await warm_whatsapp_connection()
    if status != "ready":
        log.error(health_message(status))
        raise SystemExit(1)
    schedule = PollSchedule(POLL_INTERVAL)

    log.info("=" * 64)
    log.info("🦋 BLUESKY REFERRAL HUNTER (TANPA LOGIN)")
    log.info("=" * 64)
    log.info(f"🔍 Target pencarian    : {SEARCH_QUERIES}")
    log.info(f"⏳ Maks umur postingan : {MAX_POST_AGE_MINUTES} menit")
    log.info(f"⏱️  Interval polling    : Tiap {POLL_INTERVAL} detik")
    log.info("📲 Output Aktif        : WhatsApp Info AI")
    log.info("=" * 64)

    try:
        while True:
            if schedule.resumed():
                await reconnect_after_sleep()
            stats["scans"] += 1
            started = time.monotonic()
            failed = False
            for query in SEARCH_QUERIES:
                try:
                    discovered, count, top_age, backoff_s = await scan_once(client(), query)
                    stats["last_posts"] = count
                    stats["last_top_age"] = top_age
                    if backoff_s > 0:
                        schedule.pause(backoff_s)
                        failed = True
                        log.warning(f"⏳ Bluesky API 429, istirahat {backoff_s}s...")
                        break

                    new_items = {u: m for u, m in discovered.items() if u not in seen_referral_urls}
                    if new_items:
                        await process_discovered_items(new_items)
                    elif stats["scans"] == 1 or stats["scans"] % 5 == 0:
                        log.info(
                            f"🔄 Scan #{stats['scans']} Bluesky [{query}] ({count} post | teratas: {top_age}): memantau <={MAX_POST_AGE_MINUTES}m."
                        )
                except Exception as e:
                    failed = True
                    log.warning(f"Error scan Bluesky ('{query}'): {e}")

            await schedule.wait(started, failed)
    except KeyboardInterrupt:
        log.info("\n🛑 Bluesky Grabber dihentikan.")
    finally:
        uptime = datetime.now() - stats["start_time"]
        log.info(f"📊 Final Stats: {stats} | Uptime: {uptime}")
        await close_client()


if __name__ == "__main__":
    run_worker("bluesky", main)
