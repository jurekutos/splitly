import { existsSync, readFileSync } from "node:fs";
import { ConfigurationError } from "./config.js";

export function assertRelease(config) {
  const expected = readFileSync(
    new URL("../.node-version", import.meta.url),
    "utf8",
  ).trim();
  if (!config.production)
    throw new ConfigurationError(
      "Release startup requires NODE_ENV=production",
    );
  if (process.versions.node !== expected)
    throw new ConfigurationError("Release requires Node.js " + expected);
  if (!existsSync(new URL("../public/app.css", import.meta.url)))
    throw new ConfigurationError(
      "Built CSS is missing. Run npm run build before pruning development dependencies.",
    );
}
