# ============================================================
# KONFIGURASI - Threads (Meta) Instant Referral Hunter
# ============================================================
import os

BASE_DIR = os.path.dirname(os.path.abspath(__file__))
ROOT_DIR = os.path.dirname(BASE_DIR)

# 1. Kata Kunci Pencarian Presisi di Threads pada tab 'Recent'
#    Gunakan URL lengkap agar Threads tidak memecah token menjadi hasil lama/umum
SEARCH_QUERIES = [
    "https://claude.ai/referral",
]

# 2. Batas Umur Postingan Maksimal (dalam menit)
#    20 menit agar hanya postingan yang benar-benar baru muncul yang langsung ditembak ke HP!
MAX_POST_AGE_MINUTES = 20

# 3. Pengaturan Browser Threads
BROWSER_HEADLESS = True
THREADS_BROWSER_DATA = os.path.join(BASE_DIR, "threads_browser_data")

# 4. Pengaturan Screenshot Realtime
SAVE_SCREENSHOT = True
SCREENSHOT_PATH = os.path.join(BASE_DIR, "threads_last_view.png")

# 5. Interval Jeda Antar Siklus (detik) - Seimbang: cukup cepat (~9-11s/scan) tapi aman dari blokir 13-menit Meta!
POLL_INTERVAL = 6

# 6. Pengaturan Kirim Otomatis ke WhatsApp HP
AUTO_CLAIM = True
PLAY_SOUND = True

# 7. File Logging Lokal Modul
LINKS_FILE = os.path.join(BASE_DIR, "grabbed_links.txt")
LOG_FILE = os.path.join(BASE_DIR, "threads.log")
