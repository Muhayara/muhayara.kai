"""
Threads (Meta) Dedicated Login Helper
=====================================
Gunakan script ini untuk login akun Threads sekali saja tanpa gangguan auto-refresh bot.
Sesi login akan tersimpan permanen di folder `threads_browser_data`.
"""

import os
import sys
import asyncio
from playwright.async_api import async_playwright
from config import ROOT_DIR, THREADS_BROWSER_DATA

if ROOT_DIR not in sys.path:
    sys.path.insert(0, ROOT_DIR)




async def main():
    os.makedirs(THREADS_BROWSER_DATA, exist_ok=True)
    print("=" * 60)
    print("🧵 THREADS LOGIN ASSISTANT")
    print("=" * 60)
    print("🌐 Membuka jendela browser Threads...")
    print("👉 Silakan login akun Threads / Instagram kamu di jendela yang terbuka.")
    print("👉 Jika sudah masuk ke beranda Threads, tutup jendela browser atau tekan Enter di sini.")
    print("=" * 60)

    async with async_playwright() as p:
        context = await p.chromium.launch_persistent_context(
            user_data_dir=THREADS_BROWSER_DATA,
            headless=False,
            viewport={"width": 1280, "height": 850},
        )
        page = context.pages[0] if context.pages else await context.new_page()
        try:
            await page.goto("https://www.threads.com/login", wait_until="domcontentloaded", timeout=30000)
        except Exception:
            await page.goto("https://www.threads.com", wait_until="domcontentloaded", timeout=30000)

        loop = asyncio.get_running_loop()
        await loop.run_in_executor(
            None,
            input,
            "\n✅ Tekan [ENTER] di terminal ini setelah kamu selesai login di browser Threads... ",
        )

        try:
            await context.close()
        except Exception:
            pass

    print("🎉 Sesi login Threads berhasil disimpan! Sekarang kamu bisa menjalankan Threads Grabber.")


if __name__ == "__main__":
    try:
        asyncio.run(main())
    except KeyboardInterrupt:
        print("\n🛑 Login Assistant ditutup.")
