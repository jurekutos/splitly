import { existsSync, lstatSync, realpathSync } from "node:fs";
import {
  basename,
  dirname,
  isAbsolute,
  join,
  relative,
  resolve,
  sep,
} from "node:path";
import { fileURLToPath } from "node:url";

export class ConfigurationError extends Error {}

const release = realpathSync(fileURLToPath(new URL("../", import.meta.url)));
const publicDir = canonicalPath(join(release, "public"));
export function canonicalPath(path) {
  const full = resolve(path);
  if (existsSync(full)) return realpathSync(full);
  const parent = dirname(full);
  return parent === full ? full : join(canonicalPath(parent), basename(full));
}

function inside(path, directory) {
  const rel = relative(directory, path);
  return (
    rel === "" ||
    (!isAbsolute(rel) && rel !== ".." && !rel.startsWith(".." + sep))
  );
}

export function storagePath(path, environment, variable) {
  if (
    environment !== "development" &&
    environment !== "test" &&
    !isAbsolute(path)
  )
    throw new ConfigurationError(variable + " must be an absolute path");
  const target = canonicalPath(path);
  if (
    inside(target, publicDir) ||
    (["staging", "production"].includes(environment) && inside(target, release))
  )
    throw new ConfigurationError(
      variable + " must be outside public assets and deployed releases",
    );
  return target;
}

// Resolving the parent keeps lock filenames stable when the database does not exist yet.
export function databaseFile(path, environment) {
  const full = resolve(path);
  if (lstatSync(full, { throwIfNoEntry: false })?.isSymbolicLink())
    throw new ConfigurationError("DATABASE_PATH must not be a symbolic link");
  return storagePath(path, environment, "DATABASE_PATH");
}
