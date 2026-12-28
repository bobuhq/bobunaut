// Generate PostgreSQL ARE ranges from the same Unicode categories as the clients.
// C collation keeps these ranges independent of the database locale.
import { readFileSync, writeFileSync } from "node:fs";
const path = "supabase/migrations/20261228214500_bobu_profile_r1.sql";
const escape = n => (n <= 65535 ? "\\u" : "\\U") + n.toString(16).padStart(n <= 65535 ? 4 : 8, "0");
function ranges(pattern) {
  const result = [];
  for (let i = 0; i <= 0x10ffff; i++) {
    if (!pattern.test(String.fromCodePoint(i))) continue;
    const start = i;
    while (i < 0x10ffff && pattern.test(String.fromCodePoint(i + 1))) i++;
    result.push(escape(start) + (i === start ? "" : "-" + escape(i)));
  }
  return result.join("");
}
const sql = readFileSync(path, "utf8");
const generated = sql.replace(/  (letters|marks) constant text := .*;/g, (_, key) =>
  "  " + key + " constant text := '" + ranges(key === "letters" ? /\p{L}/u : /\p{M}/u) + "';");
if (process.argv.includes("--write")) writeFileSync(path, generated);
else if (sql !== generated) throw Error("Unicode ranges differ from this Node Unicode version");
