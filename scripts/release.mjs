// Only ship JS corresponding to current TypeScript sources. Never archive dist/ wholesale.
import { createHash, randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync, readdirSync, writeFileSync, renameSync } from "node:fs";
import { dirname, join } from "node:path";

export function inputs() {
  const sources = readdirSync("src", { recursive: true }).filter(name => name.endsWith(".ts"))
    .map(name => name.replaceAll("\\", "/")).sort();
  const hash = createHash("sha256");
  for (const path of ["tsconfig.json", "tsconfig.build.json", "package.json", "pnpm-lock.yaml",
    "pnpm-workspace.yaml", ...sources.map(name => "src/" + name)]) {
    if (!lstatSync(path).isFile()) throw Error("Input build harus file biasa.");
    hash.update(path + "\0").update(createHash("sha256").update(readFileSync(path)).digest());
  }
  return { digest: hash.digest("hex"), names: sources.filter(name => !name.endsWith(".d.ts"))
    .map(name => name.slice(0, -3) + ".js") };
}

export function pack(file, before) {
  const { digest, names } = inputs();
  if (before !== digest) throw Error("Sumber berubah selama build. Ulangi pnpm build.");
  const files = Object.fromEntries(names.map(name => {
    const path = join("dist", name);
    if (!lstatSync(path).isFile()) throw Error("Output build harus file biasa.");
    return [name, readFileSync(path, "utf8").replace(/\n\/\/# sourceMappingURL=[^\n]+\s*$/, "\n")];
  }));
  const tmp = file + "." + randomUUID();
  writeFileSync(tmp, JSON.stringify({ digest, files }, null, 2) + "\n", { flag: "wx" });
  renameSync(tmp, file);
}

export function unpack(file, dir, commit) {
  const { digest, names } = inputs();
  const release = JSON.parse(readFileSync(file, "utf8"));
  if (release.digest !== digest || !release.files || Object.keys(release.files).length !== names.length)
    throw Error("Paket tidak sesuai dengan kode. Jalankan pnpm build di laptop dan sertakan hasilnya.");
  for (const name of names) {
    // Paths come from the local source tree, never from arbitrary archive keys.
    const js = release.files[name];
    if (!Object.hasOwn(release.files, name) || typeof js !== "string")
      throw Error("Isi paket tidak lengkap.");
    const path = join(dir, name);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, js, { flag: "wx" });
  }
  const info = JSON.stringify({ commit, id: randomUUID(), builtAt: new Date().toISOString() });
  writeFileSync(join(dir, "build-info.json"), info, { flag: "wx" });
  return info;
}
