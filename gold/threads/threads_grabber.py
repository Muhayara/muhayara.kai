"""
Threads (Meta) Referral Auto-Grabber (V5 - Rich Metadata + GraphQL & Card Sniffer)
==================================================================================
1. Mencari langsung `https://claude.ai/referral/` dengan filter `Recent` (`serp_type=recent`).
2. Mengekstrak link referral segar (<= MAX_POST_AGE_MINUTES) beserta DATA LENGKAP sumbernya:
   - Username Pengirim (`@username`)
   - Link Postingan / Balasan Threads Asli (`https://www.threads.com/@user/post/...`)
   - Umur Postingan & Isi Caption
3. Mengirim tautan referral ke
   `WhatsApp Info AI` di HP kamu!
"""

import os
import re
import sys
import json
import time
import asyncio
import logging
import platform
import threading
from datetime import datetime
from urllib.parse import unquote, parse_qs, urlparse, quote
from playwright.async_api import async_playwright

from browser_session import monitor_profile, open_profile, verify_login
from config import (
    ROOT_DIR,
    SEARCH_QUERIES,
    MAX_POST_AGE_MINUTES,
    BROWSER_HEADLESS,
    SAVE_SCREENSHOT,
    SCREENSHOT_PATH,
    POLL_INTERVAL,
    AUTO_CLAIM,
    PLAY_SOUND,
    LINKS_FILE,
    LOG_FILE,
)

sys.path.insert(0, ROOT_DIR)
from polling import PollSchedule, retry_seconds
from preflight import run_worker
from whatsapp_notifier import (
    confirmed_links,
    dispatch_referrals,
    warm_whatsapp_connection,
    health_message,
    reconnect_after_sleep,
    send_whatsapp_status_notice,
)

if sys.platform == "win32":
    try:
        sys.stdout.reconfigure(encoding="utf-8", errors="replace")
        sys.stderr.reconfigure(encoding="utf-8", errors="replace")
    except Exception:
        pass

logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s [%(levelname)s] [Threads] %(message)s",
    datefmt="%H:%M:%S",
    handlers=[
        logging.FileHandler(LOG_FILE, encoding="utf-8"),
        logging.StreamHandler(sys.stdout),
    ],
)
log = logging.getLogger("threads")

REFERRAL_RE = re.compile(
    r"(?:https?://)?claude[.,\[\]\s]*ai/referral/([a-zA-Z0-9_-]{8,32})(?![a-zA-Z0-9_-])",
    re.IGNORECASE,
)


seen_referral_urls = set()
pending_urls: set[str] = set()

stats = {
    "scans": 0,
    "referrals_found": 0,
    "notified": 0,
    "start_time": datetime.now(),
}


def _beep_sound():
    if PLAY_SOUND and platform.system() == "Windows":
        try:
            import winsound
            for _ in range(4):
                winsound.Beep(1400, 140)
                winsound.Beep(2000, 220)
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


def load_seen_links_from_disk():
    seen_referral_urls.update(confirmed_links())
    if seen_referral_urls:
        log.info(f"📂 Memuat {len(seen_referral_urls)} link riwayat dari disk (anti-duplikat aktif).")


def save_link_local(url: str, status: str, also_root: bool = False):
    ts = datetime.now().strftime("%Y-%m-%d %H:%M:%S")
    entry = f"[{ts}] [{status}] [Threads] {url}\n"
    try:
        with open(LINKS_FILE, "a", encoding="utf-8") as f:
            f.write(entry)
        if also_root:
            root_links = os.path.join(ROOT_DIR, "grabbed_links.txt")
            with open(root_links, "a", encoding="utf-8") as f:
                f.write(entry)
    except Exception as e:
        log.error(f"Gagal simpan link: {e}")


def decode_candidate_codes(raw: str) -> list[str]:
    """Ekstrak link referral Claude baik dari teks polos, JSON ter-encode, maupun wrapper l.threads/l.instagram."""
    if not raw:
        return []

    candidates_text: list[str] = []
    cleaned = raw.replace("\\/", "/")
    candidates_text.append(cleaned)
    candidates_text.append(unquote(unquote(cleaned)))

    # Ekstrak tiap URL wrapper l.threads.com / l.instagram.com secara terpisah agar tidak rusak oleh '#' atau JSON
    for wrap_url in re.findall(r"https?://l\.(?:threads|instagram)\.[^\"'<>\s\\]+", cleaned, re.IGNORECASE):
        try:
            parsed = urlparse(wrap_url)
            target = parse_qs(parsed.query).get("u", [""])[0]
            if target:
                candidates_text.append(unquote(unquote(target)))
        except Exception:
            pass

    results: list[str] = []
    seen_local: set[str] = set()
    for text_chunk in candidates_text:
        for m in REFERRAL_RE.finditer(text_chunk):
            trailing = text_chunk[m.end():].lstrip()
            if trailing.startswith(("…", "...")):
                continue
            code = m.group(1).strip()
            if len(code) >= 8 and not code.startswith(".."):
                full_url = f"https://claude.ai/referral/{code}"
                if full_url not in seen_local:
                    seen_local.add(full_url)
                    results.append(full_url)
    return results


def extract_fresh_from_threads_json(obj, now_ts: float, max_age_sec: float, out_map: dict):
    """Telusuri JSON GraphQL/SSR Threads beserta metadata `@username`, `post_url`, `post_age`, & `caption`."""
    if isinstance(obj, dict):
        taken_at = obj.get("taken_at")
        if isinstance(taken_at, (int, float)) and taken_at > 1_600_000_000:
            age_sec = now_ts - float(taken_at)
            if -120 <= age_sec <= max_age_sec:
                user_obj = obj.get("user") if isinstance(obj.get("user"), dict) else {}
                uname = user_obj.get("username") or ""
                post_code = obj.get("code") or ""
                author = f"@{uname}" if uname else "Pengguna Threads"
                post_url = f"https://www.threads.com/@{uname}/post/{post_code}" if (uname and post_code) else ""
                cap_obj = obj.get("caption")
                caption = cap_obj.get("text", "") if isinstance(cap_obj, dict) else ""

                meta = {
                    "author": author,
                    "published": taken_at,
                    "post_url": post_url,
                    "post_age": format_age_label(age_sec),
                    "caption": caption.strip(),
                }

                # Serialisasi tanpa quoted_post/reposted_post agar link lama dalam kutipan tidak terbawa sebagai postingan baru
                obj_own = {
                    k: v
                    for k, v in obj.items()
                    if k not in ("quoted_post", "reposted_post", "quoted_post_info", "share_info")
                }
                serialized = json.dumps(obj_own, ensure_ascii=False)
                for url in decode_candidate_codes(serialized):
                    out_map.setdefault(url, meta)

            for k, v in obj.items():
                if k not in ("caption", "quoted_post", "reposted_post", "quoted_post_info", "share_info") and isinstance(v, (dict, list)):
                    extract_fresh_from_threads_json(v, now_ts, max_age_sec, out_map)
            return

        for v in obj.values():
            if isinstance(v, (dict, list)):
                extract_fresh_from_threads_json(v, now_ts, max_age_sec, out_map)
    elif isinstance(obj, list):
        for item in obj:
            if isinstance(item, (dict, list)):
                extract_fresh_from_threads_json(item, now_ts, max_age_sec, out_map)


_JSON_SCRIPT = re.compile(
    rb"""<script\b[^>]*\stype=["']application/json["'][^>]*>(.*?)</script>""", re.I | re.S
)


def search_edges(value):
    """Only consider the search connection, never recommendations in the same HTML."""
    if isinstance(value, dict):
        results = value.get("searchResults")
        if isinstance(results, dict) and isinstance(results.get("edges"), list):
            yield from results["edges"]
        value = value.values()
    elif not isinstance(value, list):
        return
    for child in value:
        if isinstance(child, (dict, list)):
            yield from search_edges(child)


async def scan_search_response(response, query):
    """Return the number of dated search posts, or zero to require a DOM scan."""
    url = urlparse(response.url)
    params = parse_qs(url.query)
    if (response.status != 200 or url.scheme != "https"
            or url.hostname not in ("threads.com", "www.threads.com")
            or url.path.rstrip("/") != "/search" or query not in SEARCH_QUERIES
            or params.get("q") != [query] or params.get("serp_type") != ["recent"]
            or "text/html" not in response.headers.get("content-type", "")):
        return 0
    items = {}
    count = 0
    try:
        html = await asyncio.wait_for(response.body(), timeout=5)
        now = time.time()
        for match in _JSON_SCRIPT.finditer(html):
            raw = match.group(1)
            if b'"searchResults"' not in raw or b'"taken_at"' not in raw:
                continue
            for edge in search_edges(json.loads(raw)):
                cards = edge["node"]["thread"]["thread_items"]
                if not cards:
                    return 0
                for card in cards:
                    post = card["post"]
                    if not 1_600_000_000 < post["taken_at"] <= now + 120:
                        return 0
                    count += 1
                    extract_fresh_from_threads_json(post, now, MAX_POST_AGE_MINUTES * 60, items)
    except Exception:
        log.debug("Data jaringan Threads belum lengkap, lanjut memeriksa halaman.")
        return 0
    if items:
        await process_discovered_items(items, query)
    return count


def attach_response_sniffer(page, schedule=None):
    async def _on_response(response):
        # Only consume API results for the configured Threads search, never the home feed.
        location = urlparse(page.url)
        query = parse_qs(location.query).get("q", [""])[0]
        endpoint = urlparse(response.url)
        if (location.hostname not in ("www.threads.com", "threads.com")
                or location.path.rstrip("/") != "/search" or query not in SEARCH_QUERIES
                or endpoint.scheme != "https"
                or not (endpoint.hostname or "").endswith((".threads.com", ".threads.net"))
                or not ("graphql" in endpoint.path or "/api/v1/" in endpoint.path)):
            return
        if response.status in (429, 403) and schedule:
            schedule.pause(retry_seconds(response.headers.get("retry-after")))
        if response.status != 200:
            return
        try:
            ctype = response.headers.get("content-type", "")
            if not any(kind in ctype for kind in ("json", "javascript", "text")):
                return
            body = await response.text()
            if "taken_at" not in body or "referral" not in body.lower():
                return
            data = json.loads(body.removeprefix("for (;;);"))
            items = {}
            extract_fresh_from_threads_json(data, datetime.now().timestamp(), MAX_POST_AGE_MINUTES * 60, items)
        except Exception:
            # Incomplete responses can still be found through the DOM.
            return
        if items:
            await process_discovered_items(items, query)

    page.on("response", _on_response)


async def check_login(page):
    log.info("🔍 Memeriksa status sesi Threads...")
    try:
        if await verify_login(page):
            log.info("Sesi Threads terverifikasi.")
            return True
        else:
            log.warning("Sesi Threads belum terverifikasi. Gunakan menu 7 untuk login.")
    except Exception as exc:
        log.warning("Pemeriksaan sesi gagal (%s).", type(exc).__name__)
    return False


_RECENT_TAB_JS = """({labels, clickIfInactive}) => {
    const norm = labels.map(l => l.toLowerCase());
    const tabs = Array.from(document.querySelectorAll('[role="tab"], a[href*="serp_type="]'));
    let recentTab = null;
    let otherExplicitActive = false;

    const isTabActive = (el) => {
        if (!el) return false;
        if (el.getAttribute('aria-selected') === 'true' || el.getAttribute('aria-current') === 'page') return true;
        const parentTab = el.closest('[role="tab"]');
        return Boolean(parentTab && parentTab.getAttribute('aria-selected') === 'true');
    };

    for (const tab of tabs) {
        const txt = (tab.innerText || '').trim().toLowerCase();
        const href = (tab.getAttribute('href') || '').toLowerCase();
        if (norm.includes(txt) || href.includes('serp_type=recent')) {
            recentTab = tab;
        } else if (isTabActive(tab)) {
            otherExplicitActive = true;
        }
    }

    if (!recentTab) return 'missing';
    if (isTabActive(recentTab) && !otherExplicitActive) return 'already';

    const parentTab = recentTab.closest('[role="tab"]');
    const explicitAttr = recentTab.getAttribute('aria-selected') || (parentTab && parentTab.getAttribute('aria-selected'));
    if (explicitAttr === null && !otherExplicitActive) {
        const fw = parseInt(window.getComputedStyle(recentTab).fontWeight || '400', 10);
        if (location.href.toLowerCase().includes('serp_type=recent') && (isNaN(fw) || fw >= 500)) {
            return 'already';
        }
    }

    if (!clickIfInactive) return 'inactive';
    recentTab.click();
    return 'clicked';
}"""


_ERROR_TEXT_JS = """
const _txt = ((document.body && document.body.innerText) || '').toLowerCase();
const _hasBlockText = _txt.includes('something went wrong') || _txt.includes('terjadi kesalahan') ||
    _txt.includes('wait a few minutes') || _txt.includes('tunggu beberapa menit') ||
    _txt.includes('try again later') || _txt.includes('coba lagi nanti') ||
    _txt.includes('continue with instagram');
"""


async def detect_threads_block_reason(page) -> str:
    """Deteksi cepat apakah halaman Threads sedang menampilkan login wall, error Meta, atau rate-limit."""
    try:
        info = await page.evaluate("""() => {
            const raw = (document.body && document.body.innerText) || '';
            const clean = raw.replace(/\\s+/g, ' ').trim();
            const low = clean.toLowerCase();
            if (low.includes('continue with instagram')) return 'login_wall: Continue with Instagram';
            if (low.includes('wait a few minutes') || low.includes('tunggu beberapa menit') || low.includes('try again later') || low.includes('coba lagi nanti')) {
                return 'rate_limit';
            }
            if (low.includes('something went wrong') || low.includes('terjadi kesalahan') || low.includes("couldn't load") || low.includes('tidak dapat memuat')) {
                return 'meta_error';
            }
            if (low.includes('no results') || low.includes('tidak ada hasil')) {
                return 'empty_results';
            }
            if (clean.length < 40) return 'blank_page (len=' + clean.length + ')';
            return 'no_feed_time';
        }""")
        return str(info or "unknown")
    except Exception as e:
        return f"eval_error: {e}"


async def ensure_recent_filter(page) -> bool:
    """Pastikan tab `Recent` / `Terbaru` benar-benar ada & aktif di DOM (bukan sekadar cek URL)."""
    try:
        await page.wait_for_function(
            f"() => {{ if (document.querySelector('[role=\"tab\"], a[href*=\"serp_type=\"], time')) return true; {_ERROR_TEXT_JS} return _hasBlockText; }}",
            timeout=4500,
        )
    except Exception:
        pass

    recent_labels = ["Recent", "Terbaru", "Recent posts", "Postingan terbaru"]
    try:
        status = await page.evaluate(_RECENT_TAB_JS, {"labels": recent_labels, "clickIfInactive": True})
        if status == "already":
            return True
        if status == "clicked":
            await asyncio.sleep(0.9)
            recheck = await page.evaluate(_RECENT_TAB_JS, {"labels": recent_labels, "clickIfInactive": False})
            return recheck == "already"

        # Fallback bila UI Threads desktop merender tab Recent sebagai elemen teks biasa
        for label in recent_labels:
            loc = page.get_by_text(label, exact=True).first
            if await loc.count() > 0 and await loc.is_visible(timeout=200):
                await loc.click()
                await asyncio.sleep(0.9)
                return True
    except Exception:
        pass

    return False


async def wait_for_threads_feed_settled(page, wait_for_posts: bool = True):
    """Tunggu hingga postingan (<time>) atau status kosong/error/login Threads muncul di DOM."""
    if wait_for_posts:
        try:
            await page.wait_for_function(
                f"() => {{ if (document.querySelector('time')) return true; {_ERROR_TEXT_JS} return _hasBlockText || _txt.includes('no results') || _txt.includes('tidak ada hasil'); }}",
                timeout=4500,
            )
        except Exception:
            pass


async def extract_initial_items(page) -> dict:
    """Inspect the initial HTML without waiting for tabs, scrolling, or hydration."""
    discovered = {}
    try:
        ssr_scripts = await page.eval_on_selector_all(
            'script[type="application/json"]',
            """els => els
                .map(e => e.textContent || '')
                .filter(t => t.toLowerCase().includes('referral') && t.includes('taken_at'))"""
        )
        now_ts = datetime.now().timestamp()
        max_age_sec = MAX_POST_AGE_MINUTES * 60.0
        for raw_json in ssr_scripts:
            try:
                parsed = json.loads(raw_json)
                extract_fresh_from_threads_json(parsed, now_ts, max_age_sec, discovered)
            except Exception:
                continue

    except Exception:
        log.debug("HTML awal belum tersedia, lanjut membaca halaman.")
    return discovered


async def extract_links_from_threads(page) -> tuple[dict[str, dict], str]:
    discovered = await extract_initial_items(page)
    top_age_info = "kosong"
    try:
        dom_result = await page.evaluate(
            """(maxAgeMinutes) => {
                const timeEls = Array.from(document.querySelectorAll('time'));
                const now = Date.now();
                const maxAgeMs = maxAgeMinutes * 60 * 1000;
                const maxAgeHours = maxAgeMinutes / 60;
                const freshItems = [];
                const bodyLower = ((document.body && document.body.innerText) || '').toLowerCase();
                let topAge = '0 post';
                if (timeEls.length) {
                    topAge = (timeEls[0].innerText || timeEls[0].textContent || '').trim() || 'ada';
                    const topDt = timeEls[0].getAttribute('datetime');
                    if (topDt) {
                        const tMs = new Date(topDt).getTime();
                        if (!isNaN(tMs)) {
                            const mins = Math.max(0, Math.floor((now - tMs) / 60000));
                            topAge = mins < 60 ? `${mins}m` : `${Math.floor(mins/60)}h`;
                        }
                    }
                } else if (bodyLower.includes('continue with instagram')) {
                    topAge = 'butuh login';
                }

                function isOldRelativeText(txt) {
                    if (!txt) return true;
                    const t = txt.trim().toLowerCase();
                    if (
                        /\\b\\d+\\s*(d|w|mo|y|hr|hari|mgg|minggu|bln|bulan|thn|tahun)\\b/.test(t) ||
                        t.includes('kemarin') || t.includes('yesterday') ||
                        /\\d+\\s*(日|週間|週|ヶ月|か月|月|年|일|주|개월|년|天)/.test(t) ||
                        /\\d{4}[-/]\\d{1,2}|\\d{1,2}[-/]\\d{1,2}[-/]\\d{2,4}/.test(t)
                    ) {
                        return true;
                    }
                    if (
                        t === 'now' || t.includes('baru') || t.includes('just now') ||
                        /^\\d+\\s*(s|sec|dtk|detik|m|min|mnt|menit|秒|分|초|분)$/.test(t)
                    ) {
                        return false;
                    }
                    const hMatch = t.match(/^(\\d+)\\s*(h|hr|jam|時間|시간|小時|小时)$/);
                    if (hMatch) {
                        return parseInt(hMatch[1], 10) > maxAgeHours;
                    }
                    return false;
                }

                for (const el of timeEls) {
                    let isOld = false;
                    let ageLabel = (el.innerText || el.textContent || '').trim();
                    const dtStr = el.getAttribute('datetime');
                    if (dtStr) {
                        const postTime = new Date(dtStr).getTime();
                        if (!isNaN(postTime)) {
                            const diffMs = now - postTime;
                            isOld = diffMs > maxAgeMs;
                            const mins = Math.max(0, Math.floor(diffMs / 60000));
                            ageLabel = mins < 1 ? 'Baru saja' : (mins < 60 ? `${mins} menit lalu` : `${Math.floor(mins/60)} jam ${mins%60} menit lalu`);
                        } else {
                            isOld = isOldRelativeText(ageLabel);
                        }
                    } else {
                        isOld = isOldRelativeText(ageLabel);
                    }

                    if (isOld) continue;

                    let card = el.parentElement;
                    while (card && card.parentElement && card.parentElement !== document.body) {
                        const parentTimeCount = card.parentElement.querySelectorAll('time').length;
                        if (parentTimeCount > 1) break;
                        card = card.parentElement;
                    }
                    if (!card) {
                        card = el.closest('[data-pressable-container="true"]') || el.closest('article');
                    }

                    if (card) {
                        const timeAnchor = el.closest('a');
                        const postUrl = timeAnchor ? (timeAnchor.href || '') : '';
                        let author = 'Pengguna Threads';
                        const uMatch = postUrl.match(/\\/@([^/?#]+)/);
                        if (uMatch) {
                            author = '@' + uMatch[1];
                        } else {
                            const profLink = Array.from(card.querySelectorAll('a[href*="/@"]'))[0];
                            if (profLink) {
                                const pm = profLink.href.match(/\\/@([^/?#]+)/);
                                if (pm) author = '@' + pm[1];
                            }
                        }

                        const links = Array.from(card.querySelectorAll('a[href]')).map(a => a.href);
                        freshItems.push({
                            author: author,
                            post_url: postUrl,
                            published: dtStr ? Date.parse(dtStr) / 1000 : null,
                            post_age: ageLabel || 'Baru saja',
                            links: links,
                            text: card.innerText || ''
                        });
                    }
                }

                return { fresh_items: freshItems, top_age: topAge };
            }""",
            MAX_POST_AGE_MINUTES,
        )

        top_age_info = dom_result.get("top_age") or top_age_info
        for item in dom_result.get("fresh_items", []):
            raw_lines = [
                ln.strip()
                for ln in (item.get("text") or "").splitlines()
                if ln.strip()
                and ln.strip().lower() not in ("join claude!", "claude.ai", "author", "translate", "terjemahkan")
                and not ln.strip().startswith("@")
            ]
            # Buang baris pertama jika sama dengan username tanpa @
            uname_plain = (item.get("author") or "").lstrip("@").lower()
            if raw_lines and raw_lines[0].lower() == uname_plain:
                raw_lines = raw_lines[1:]
            # Buang baris waktu pendek di awal
            if raw_lines and len(raw_lines[0]) <= 12 and any(c.isdigit() for c in raw_lines[0]):
                raw_lines = raw_lines[1:]

            meta = {
                "published": item.get("published"),
                "author": item.get("author") or "Pengguna Threads",
                "post_url": item.get("post_url") or "",
                "post_age": item.get("post_age") or "Baru saja",
                "caption": " ".join(raw_lines)[:220],
            }

            # Prioritaskan anchor href (`l.threads.com/?u=...` lengkap) lebih dulu sebelum teks caption
            link_urls: list[str] = []
            for link in item.get("links", []):
                for url in decode_candidate_codes(link):
                    link_urls.append(url)
                    discovered.setdefault(url, meta)
            for url in decode_candidate_codes(item.get("text", "")):
                if any(lu.startswith(url) for lu in link_urls):
                    continue
                discovered.setdefault(url, meta)

    except Exception as e:
        if "closed" not in str(e).lower():
            log.error(f"Error saat mengekstrak halaman Threads: {e}")

    return discovered, top_age_info


async def create_browser_context(playwright_instance):
    return await open_profile(playwright_instance, monitor_profile(), headless=BROWSER_HEADLESS)


async def process_discovered_items(items: dict[str, dict], query: str):
    # Reserve before the first await. GraphQL, initial HTML and DOM may overlap.
    fresh = [url for url in items if url not in seen_referral_urls and url not in pending_urls]
    if not fresh:
        return
    for url in fresh:
        published = items[url].get("published")
        if published:
            log.info("Umur postingan saat ditemukan %.2f detik", max(0, time.time() - published))
    pending_urls.update(fresh)
    stats["referrals_found"] += len(fresh)
    try:
        results = await dispatch_referrals(fresh) if AUTO_CLAIM else dict.fromkeys(fresh, "found")
        for url, status in results.items():
            if status in ("notified", "duplicate", "found"):
                seen_referral_urls.add(url)
            else:
                log.warning("Gagal mengirim referral (%s)", status)
            if status == "notified":
                stats["notified"] += 1
            save_link_local(url, status.upper(), also_root=not AUTO_CLAIM)
        if "notified" in results.values() or not AUTO_CLAIM:
            play_alert()
    finally:
        pending_urls.difference_update(fresh)


async def main():
    load_seen_links_from_disk()
    status = await warm_whatsapp_connection()
    if status != "ready":
        log.error(health_message(status))
        raise SystemExit(1)
    schedule = PollSchedule(POLL_INTERVAL)

    log.info("=" * 62)
    log.info("🧵 THREADS REFERRAL HUNTER (V6.1 ACCURATE RECENT -> WHATSAPP INFO AI)")
    log.info("=" * 62)
    log.info(f"🔍 Target pencarian    : {SEARCH_QUERIES}")
    log.info(f"⏳ Maks umur postingan : {MAX_POST_AGE_MINUTES} menit")
    log.info(f"⏱️  Interval refresh    : Tiap {POLL_INTERVAL} detik")
    log.info("📲 Output Aktif        : WhatsApp Info AI")
    log.info("=" * 62)

    async with async_playwright() as p:
        context = await create_browser_context(p)
        page = context.pages[0] if context.pages else await context.new_page()
        attach_response_sniffer(page, schedule)

        if not await check_login(page):
            await context.close()
            raise SystemExit(1)

        log.info("\n👀 Monitoring pencarian Recent Threads aktif 24/7!")
        log.info("   Tekan Ctrl+C untuk berhenti.\n")

        logged_out_streak = 0
        logged_out_alerted = False
        empty_streak = 0

        try:
            while True:
                if schedule.resumed():
                    await reconnect_after_sleep()
                    if not await check_login(page):
                        raise SystemExit(1)
                stats["scans"] += 1
                started = time.monotonic()
                failed = False

                for query in SEARCH_QUERIES:
                    try:
                        if context is None or page.is_closed():
                            log.warning("🔄 Browser Threads tertutup. Melakukan restart context...")
                            try:
                                if context:
                                    await context.close()
                            except Exception:
                                pass
                            context = await create_browser_context(p)
                            page = context.pages[0] if context.pages else await context.new_page()
                            attach_response_sniffer(page, schedule)

                        encoded_q = quote(query, safe="")
                        target_url = f"https://www.threads.com/search?q={encoded_q}&serp_type=recent"
                        before = stats["referrals_found"]
                        response = await page.goto(target_url, wait_until="commit", timeout=25000)
                        if response and response.status >= 400:
                            failed = True
                            if response.status in (429, 403):
                                schedule.pause(retry_seconds(response.headers.get("retry-after")))
                            log.warning("Pencarian Threads HTTP %d, pemindaian dijeda.", response.status)
                            break

                        posts = await scan_search_response(response, query) if response else 0
                        # Verify the rendered Recent tab on startup, periodically and after errors.
                        audit = stats["scans"] == 1 or stats["scans"] % 5 == 0
                        found_early = stats["referrals_found"] > before
                        if posts and not (audit or found_early or empty_streak or logged_out_streak or schedule.failures):
                            continue

                        await page.wait_for_load_state("domcontentloaded", timeout=25000)
                        initial, _ = await extract_links_from_threads(page)
                        initial = {u: m for u, m in initial.items() if u not in seen_referral_urls}
                        if initial:
                            await process_discovered_items(initial, query)
                        recent_ok = await ensure_recent_filter(page)
                        await wait_for_threads_feed_settled(page, wait_for_posts=True)

                        try:
                            await page.evaluate("window.scrollBy(0, 600)")
                            await asyncio.sleep(0.25)
                        except Exception:
                            pass

                        current_map, top_age = await extract_links_from_threads(page)
                        new_items = {u: m for u, m in current_map.items() if u not in seen_referral_urls and u not in initial}
                        if new_items:
                            await process_discovered_items(new_items, query)
                        if top_age == "butuh login":
                            logged_out_streak += 1
                            if logged_out_streak >= 3 and not logged_out_alerted:
                                log.error("❌ Sesi Threads ter-logout (`Continue with Instagram`)! Jalankan Menu [7] untuk login ulang.")
                                logged_out_alerted = await send_whatsapp_status_notice("threads_login")
                        else:
                            logged_out_streak = 0
                            logged_out_alerted = False

                        feed_missing = (not recent_ok) or top_age in ("0 post", "kosong", "butuh login")
                        should_restart_ctx = False
                        if feed_missing:
                            reason = await detect_threads_block_reason(page)
                            failed = not (recent_ok and reason == "empty_results")
                            if reason.startswith(("rate_limit", "login_wall")):
                                schedule.pause(60)
                            empty_streak = empty_streak + 1 if failed else 0
                            if empty_streak == 2 or (empty_streak and empty_streak % 5 == 0):
                                log.warning(
                                    f"⚠️ Threads feed tertahan ({empty_streak}x berturut-turut) -> {reason}"
                                )
                                should_restart_ctx = empty_streak >= 6 and reason.startswith(("blank_page", "no_feed_time"))
                        else:
                            if empty_streak >= 2:
                                log.info(f"✅ Threads feed pulih kembali (teratas: {top_age}) setelah {empty_streak}x gagal!")
                            empty_streak = 0

                        if SAVE_SCREENSHOT and (found_early or initial or new_items or audit or empty_streak == 2):
                            try:
                                await page.evaluate("window.scrollTo(0, 0)")
                                await asyncio.sleep(0.1)
                                await page.screenshot(path=SCREENSHOT_PATH)
                            except Exception:
                                pass

                        if should_restart_ctx:
                            log.warning("🔄 Merestart browser Threads untuk memulihkan sesi SPA/rate-limit...")
                            try:
                                await context.close()
                            except Exception:
                                pass
                            await asyncio.sleep(1.0)
                            context = await create_browser_context(p)
                            page = context.pages[0] if context.pages else await context.new_page()
                            attach_response_sniffer(page, schedule)
                            empty_streak = 0

                        if not new_items and (stats["scans"] == 1 or stats["scans"] % 5 == 0):
                            tab_label = "Recent aktif" if recent_ok else "Tab Recent tdk terdeteksi"
                            log.info(
                                f"🔄 Scan #{stats['scans']} Threads [{query}] ({tab_label} | teratas: {top_age}): memantau <=20m."
                            )

                    except Exception as e:
                        failed = True
                        if "closed" in str(e).lower() or "target" in str(e).lower():
                            try:
                                if context:
                                    await context.close()
                            except Exception:
                                pass
                            try:
                                context = await create_browser_context(p)
                                page = context.pages[0] if context.pages else await context.new_page()
                                attach_response_sniffer(page, schedule)
                            except Exception as re_err:
                                log.error(f"Gagal restart browser: {re_err}")
                                await asyncio.sleep(5)
                        else:
                            log.warning(f"Error saat scan Threads ('{query}'): {e}")

                await schedule.wait(started, failed)

        except KeyboardInterrupt:
            log.info("\n🛑 Threads Grabber dihentikan.")
        finally:
            try:
                await context.close()
            except Exception:
                pass
            uptime = datetime.now() - stats["start_time"]
            log.info(f"📊 Final Stats: {stats} | Uptime: {uptime}")


if __name__ == "__main__":
    run_worker("threads", main)
