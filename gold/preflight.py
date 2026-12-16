"""Read-only Gold checks and per-source Linux locks shared by the menu and workers."""
import asyncio
from contextlib import ExitStack, contextmanager
import fcntl
import os
from pathlib import Path
import signal
import stat
import subprocess
import sys
import time

import whatsapp_notifier as wa

ROOT = Path(__file__).resolve().parent
SOURCES = {"threads": ROOT / "threads/threads_grabber.py",
           "bluesky": ROOT / "bluesky/bluesky_grabber.py"}


@contextmanager
def source_lock(script):
    # Lock the existing directory. No PID files to trust or delete after crashes.
    fd = os.open(script.parent, os.O_RDONLY | os.O_DIRECTORY)
    try:
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        yield fd
    finally:
        os.close(fd)


def profile_problem():
    try:
        from threads.browser_session import monitor_profile
        profile = monitor_profile()
    except ImportError:
        return "Playwright belum siap. Pasang requirements.txt di gold/.venv."
    except RuntimeError:
        return "Brave untuk profil Threads tidak ditemukan."
    if os.path.lexists(profile / "SingletonLock"):
        return "Profil Threads terkunci. Tutup jendela khusus Gold tanpa logout."
    if not (profile / "Default").is_dir():
        return "Profil Threads belum tersedia. Login lewat menu 7."
    return None


def socket_problem():
    path = Path(wa.GOLD_SOCKET)
    if not path.is_absolute():
        return "Isi GOLD_SOCKET di .env dengan path absolut."
    try:
        parent = path.parent.lstat()
        endpoint = path.lstat()
    except OSError:
        return "Socket belum tersedia. Jalankan Bot 2 dan periksa GOLD_SOCKET."
    if (not stat.S_ISDIR(parent.st_mode) or not stat.S_ISSOCK(endpoint.st_mode)
            or any(item.st_uid != os.getuid() or item.st_mode & 0o077 for item in (parent, endpoint))):
        return "Periksa pemilik dan izin privat direktori (0700) serta socket (0600)."
    return None


async def check_bridge(preview):
    problem = socket_problem()
    if problem:
        print("[GAGAL]", problem)
        return False
    try:
        status = await wa.warm_whatsapp_connection()
        if status != "ready":
            print("[GAGAL]", wa.health_message(status))
            return False
        print("[OK] WhatsApp terhubung • Info AI di Muhayara Corp terverifikasi.")
        if preview:
            return await wa.show_preview()
        return True
    finally:
        await wa.close_client()


def supervise(locks):
    children = []
    try:
        for source, fd in locks.items():
            children.append(subprocess.Popen(
                [sys.executable, "-u", str(SOURCES[source]), str(fd)],
                pass_fds=(fd,), start_new_session=True,
            ))
        print("Tekan Ctrl+C untuk berhenti.")
        while children:
            for child in children.copy():
                status = child.poll()
                if status is not None:
                    children.remove(child)
                    if status:
                        return 1
            if children:
                time.sleep(0.25)
        return 0
    finally:
        for child in children:
            if child.poll() is None:
                child.send_signal(signal.SIGINT)
        deadline = time.monotonic() + 6
        for child in children:
            try:
                child.wait(timeout=max(0, deadline - time.monotonic()))
            except subprocess.TimeoutExpired:
                # Only our own private process group, including browser helpers.
                try:
                    os.killpg(child.pid, signal.SIGKILL)
                except ProcessLookupError:
                    pass
                child.wait()


def launch(sources, *, preview=False):
    print("Pemeriksaan Gold • tanpa pengiriman")
    with ExitStack() as stack:
        locks = {}
        for source in sources:
            script = SOURCES[source]
            try:
                locks[source] = stack.enter_context(source_lock(script))
                print(f"[OK] {source.title()} belum berjalan.")
            except BlockingIOError:
                print(f"[GAGAL] {source.title()} sedang berjalan. Hentikan dengan Ctrl+C di terminal asal.")
            except OSError:
                print(f"[GAGAL] Direktori {source.title()} tidak bisa diakses.")
        ok = len(locks) == len(sources)
        if "threads" in locks:
            problem = profile_problem()
            if problem:
                print("[GAGAL]", problem)
                ok = False
            else:
                print("[OK] Profil Threads tersedia. Login diperiksa saat pemantau dimulai.")
        if not asyncio.run(check_bridge(preview)) or not ok:
            print("Gold belum siap.")
            return 1
        print("Gold siap.")
        return 0 if preview else supervise(locks)


def run_worker(source, main):
    # Direct invocation goes through the same checks as the menu.
    if len(sys.argv) == 1:
        raise SystemExit(launch([source]))
    fd = int(sys.argv[1])
    if not os.path.samestat(os.fstat(fd), SOURCES[source].parent.stat()):
        raise SystemExit("Kunci pemantau tidak valid.")
    fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
    try:
        asyncio.run(main())
    except KeyboardInterrupt:
        pass


def interrupt(*_):
    raise KeyboardInterrupt


if __name__ == "__main__":
    signal.signal(signal.SIGTERM, interrupt)
    try:
        selected = sys.argv[1:]
        if any(name not in SOURCES for name in selected) or len(set(selected)) != len(selected):
            raise SystemExit("Pilihan sumber tidak valid.")
        raise SystemExit(launch(selected or list(SOURCES), preview=not selected))
    except KeyboardInterrupt:
        print("Gold dihentikan.")
        raise SystemExit(130)
