import { hashPassword, matchesPassword } from "./accounts.js";
import sharp from "sharp";
import { readFileSync } from "node:fs";

const expected = readFileSync(
  new URL("../.node-version", import.meta.url),
  "utf8",
).trim();
if (process.platform !== "linux" && process.argv.includes("--linux")) {
  console.error("Run this verification on the target Linux architecture.");
  process.exitCode = 1;
} else {
  if (process.versions.node !== expected)
    throw new Error("Run this verification with Node.js " + expected);
  const proof = "splitly-native-runtime-check";
  if (!(await matchesPassword(await hashPassword(proof), proof)))
    throw new Error("Argon2 verification failed");
  const content = await sharp({
    create: { width: 1, height: 1, channels: 3, background: "#000" },
  })
    .webp()
    .toBuffer();
  if ((await sharp(content).metadata()).format !== "webp")
    throw new Error("Sharp verification failed");
  console.log(
    "Argon2 and Sharp verified on " + process.platform + "/" + process.arch,
  );
}
