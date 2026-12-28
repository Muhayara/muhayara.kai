import { describe, expect, it } from "vitest";
import { parseEnv } from "../../src/config/env.js";

describe("parseEnv", () => {
  it("parses valid minimal environment with safe DM-only and whitelist defaults", () => {
    const env = parseEnv({
      OWNER_NUMBERS: "+62 812-3456-7890, 6289876543210",
    });

    expect(env.botName).toBe("Muhayara.Kai");
    expect(env.ownerNumbers).toEqual(["6281234567890", "6289876543210"]);
    expect(env.prefixes).toEqual([".", "!", "/"]);
    expect(env.accessMode).toBe("whitelist");
    expect(env.dmOnly).toBe(true);
    expect(env.pairingNumber).toBeNull();
    expect(env.waAuthMethod).toBe("qr");
    expect(env.waBrowserProfile).toBe("web");
  });

  it("sorts prefixes longest-first so multi-character prefixes match before single-char prefixes", () => {
    const env = parseEnv({
      OWNER_NUMBERS: "6281234567890",
      PREFIXES: "., !, //",
      PAIRING_NUMBER: "+62 811-2233-4455",
      DM_ONLY: "false",
    });

    expect(env.prefixes[0]).toBe("//");
    expect(env.pairingNumber).toBe("6281122334455");
    expect(env.dmOnly).toBe(false);
  });

  it("throws when OWNER_NUMBERS is missing or contains no valid phone digits", () => {
    expect(() => parseEnv({})).toThrow(/OWNER_NUMBERS/i);
    expect(() => parseEnv({ OWNER_NUMBERS: "abc" })).toThrow(/OWNER_NUMBERS/i);
  });

  it("extracts numbered jere_xd1 / jere_xd2 keys and strips inline comments cleanly", () => {
    const env = parseEnv({
      OWNER_NUMBERS: "6281234567890",
      jere_xd2: "SECOND_KEY_123456 # akun kedua",
      jere_xd1: "FIRST_KEY_123456 # akun pertama",
    });

    expect(env.jerexdApiKeys).toEqual(["FIRST_KEY_123456", "SECOND_KEY_123456"]);
  });
});
