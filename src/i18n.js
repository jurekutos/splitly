import { readFileSync } from "node:fs";

export const locales = ["sl", "en", "de"];
export const themes = ["light", "dark"];
const dictionaries = Object.fromEntries(
  locales.map((locale) => [
    locale,
    JSON.parse(
      readFileSync(
        new URL("./locales/" + locale + ".json", import.meta.url),
        "utf8",
      ),
    ),
  ]),
);

export function translate(locale) {
  const dictionary = dictionaries[locale] || dictionaries.sl;
  return (key) => dictionary[key] ?? dictionaries.sl[key] ?? key;
}
