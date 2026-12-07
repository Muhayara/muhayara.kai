import { parseEnv } from "../src/config/env.js";
import { migrateMultiFileAuthToSqlite } from "../src/core/auth/sqlite-auth-provider.js";
import { createLogger } from "../src/utils/logger.js";

async function run(): Promise<void> {
  const args = new Set(process.argv.slice(2));
  const deleteOldDir = args.has("--delete-old");

  const env = parseEnv();
  const logger = createLogger(env.logLevel);

  process.stdout.write(
    `🔄 Memigrasikan sesi WhatsApp Baileys:\n` +
      `   Sumber (MultiFile) : ${env.authDir}\n` +
      `   Tujuan (SQLite WAL): ${env.authDbPath}\n\n`,
  );

  const result = await migrateMultiFileAuthToSqlite({
    authDir: env.authDir,
    authDbPath: env.authDbPath,
    deleteOldDir,
    logger,
  });

  process.stdout.write(
    `✅ Migrasi Auth ke SQLite Selesai & Terverifikasi!\n` +
      `   • Sesi Tertaut Aktif : ${result.hasEstablishedSession ? "YA (Tanpa perlu scan QR ulang)" : "Belum tertaut"}\n` +
      `   • Total Signal Keys  : ${result.totalKeysCopied}\n` +
      `   • Verifikasi 1:1     : ${result.verified ? "OK" : "GAGAL"}\n` +
      `   • Folder Lama Dihapus: ${result.deletedOldDir ? "Ya (--delete-old)" : "Tidak (disimpan sebagai backup aman)"}\n\n` +
      `👉 Langkah selanjutnya: ubah AUTH_STORAGE=sqlite di file .env Anda, lalu jalankan ulang bot.\n`,
  );
}

run().catch((err: unknown) => {
  const msg = err instanceof Error ? err.message : String(err);
  process.stderr.write(`❌ Gagal memigrasikan sesi auth ke SQLite: ${msg}\n`);
  process.exit(1);
});
