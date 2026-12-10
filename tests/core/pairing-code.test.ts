import { expect, it, vi } from "vitest";
import { showPairingCode } from "../../src/core/auth/pairing-code.js";

function makePairing(isTTY = true) {
  const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  const terminal = { isTTY, write: vi.fn() };
  return {
    number: "6280000009421",
    logger,
    terminal,
    requestCode: vi.fn(async () => "ABCD1234"),
    isLinking: vi.fn(() => true),
  };
}

it("shows the code only on the interactive terminal and logs a masked number", async () => {
  const pairing = makePairing();
  await showPairingCode(pairing);

  expect(pairing.requestCode).toHaveBeenCalledWith(pairing.number);
  expect(pairing.terminal.write).toHaveBeenCalledWith(expect.stringContaining("ABCD-1234"));
  expect(pairing.terminal.write).toHaveBeenCalledWith(expect.stringContaining("****9421"));
  expect(pairing.logger.info).toHaveBeenCalledWith({ pairingNumber: "****9421" }, expect.any(String));
});

it("skips pairing without an interactive terminal or with an inactive attempt", async () => {
  const headless = makePairing(false);
  await showPairingCode(headless);
  expect(headless.requestCode).not.toHaveBeenCalled();
  expect(headless.terminal.write).not.toHaveBeenCalled();
  expect(headless.logger.warn).toHaveBeenCalledWith({ pairingNumber: "****9421" }, expect.any(String));

  const finished = makePairing();
  finished.isLinking.mockReturnValue(false);
  await showPairingCode(finished);
  expect(finished.requestCode).not.toHaveBeenCalled();
  expect(finished.terminal.write).not.toHaveBeenCalled();
});

it("discards codes that arrive after linking ends and keeps raw pairing errors out of logs", async () => {
  const finished = makePairing();
  finished.requestCode.mockImplementation(async () => {
    finished.isLinking.mockReturnValue(false);
    return "ABCD1234";
  });
  await showPairingCode(finished);
  expect(finished.terminal.write).not.toHaveBeenCalled();
  expect(finished.logger.info).not.toHaveBeenCalled();

  const failed = makePairing();
  failed.requestCode.mockRejectedValue(new Error(`ABCD1234 for ${failed.number}`));
  await showPairingCode(failed);
  expect(failed.terminal.write).not.toHaveBeenCalled();
  expect(failed.logger.error).toHaveBeenCalledWith({ pairingNumber: "****9421" }, expect.any(String));
});
