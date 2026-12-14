# ============================================================
# KONFIGURASI - Bluesky Instant Referral Hunter (0% Suspend)
# ============================================================
import os

BASE_DIR = os.path.dirname(os.path.abspath(__file__))
ROOT_DIR = os.path.dirname(BASE_DIR)

# 1. Kata Kunci Pencarian Publik di Bluesky API (tanpa login / tanpa API key)
SEARCH_QUERIES = [
    "claude.ai/referral",
]

# 2. Batas Umur Postingan Maksimal (dalam menit)
MAX_POST_AGE_MINUTES = 20

# 3. Interval Polling API Publik Bluesky (detik)
POLL_INTERVAL = 10

# 4. Pengaturan Kirim Otomatis ke WhatsApp HP
AUTO_CLAIM = True
PLAY_SOUND = True

# 5. File Logging Lokal Modul
LINKS_FILE = os.path.join(BASE_DIR, "grabbed_links.txt")
LOG_FILE = os.path.join(BASE_DIR, "bluesky.log")
