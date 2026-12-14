"""Manual login. Only verify after closing the interactive browser."""
import asyncio
import os
from playwright.async_api import async_playwright, Error as BrowserError
from browser_session import BRAVE, BRAVE_PROFILE, CHROMIUM_PROFILE, VERIFIED, open_profile, verify_login


async def main():
    profile = BRAVE_PROFILE if BRAVE else CHROMIUM_PROFILE
    profile.mkdir(mode=0o700, parents=True, exist_ok=True)
    if os.path.lexists(profile / "SingletonLock"):
        print("Profil Gold sedang terkunci. Tutup jendela Gold dan hentikan pemantau Threads dahulu.")
        return False

    print("Login Instagram di tab pertama. Lalu buka tab Threads dan pilih Lanjutkan dengan Instagram.")
    print("Setelah masuk ke beranda Threads, tutup semua jendela profil Gold untuk verifikasi.")
    async with async_playwright() as p:
        if BRAVE:
            print("Membuka Brave dengan profil khusus Gold.")
            proc = await asyncio.create_subprocess_exec(
                BRAVE, f"--user-data-dir={profile}", "--no-first-run",
                "--no-default-browser-check", "--disable-background-mode",
                "https://www.instagram.com/", "https://www.threads.com/login",
                stdout=asyncio.subprocess.DEVNULL, stderr=asyncio.subprocess.DEVNULL,
            )
            if await proc.wait() != 0 or os.path.lexists(profile / "SingletonLock"):
                print("Brave belum ditutup dengan benar. Tutup jendela Gold lalu ulangi menu 7.")
                return False
        else:
            print("Brave tidak tersedia. Membuka Chromium khusus Gold.")
            ctx = await open_profile(p, profile, headless=False)
            try:
                page = ctx.pages[0] if ctx.pages else await ctx.new_page()
                await page.goto("https://www.instagram.com/", wait_until="domcontentloaded")
                threads = await ctx.new_page()
                await threads.goto("https://www.threads.com/login", wait_until="domcontentloaded")
                await page.bring_to_front()
                await ctx.wait_for_event("close", timeout=0)
            finally:
                await ctx.close()

        print("Memeriksa sesi dari profil pemantau...")
        ctx = await open_profile(p, profile)
        try:
            page = ctx.pages[0] if ctx.pages else await ctx.new_page()
            valid = await verify_login(page)
        finally:
            await ctx.close()
        if not valid:
            print("Sesi Threads belum terverifikasi. Pastikan tab Threads sudah masuk, lalu ulangi menu 7.")
            return False
        if BRAVE:
            VERIFIED.touch(mode=0o600)
        print("Sesi Threads terverifikasi. Gunakan menu 2 untuk Threads atau 1 untuk kedua sumber.")
        return True


if __name__ == "__main__":
    try:
        raise SystemExit(0 if asyncio.run(main()) else 1)
    except KeyboardInterrupt:
        print("Login dibatalkan.")
    except (BrowserError, OSError) as exc:
        print(f"Gagal membuka atau memeriksa browser ({type(exc).__name__}). Periksa koneksi dan tutup profil Gold.")
        raise SystemExit(1)
