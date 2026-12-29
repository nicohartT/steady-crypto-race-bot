// Entrypoint (Node 22+). Grader sandbox: no network, no secrets.
// Requirement: copy PREDICTED.json to /output/PREDICTED.json.
import { copyFileSync, existsSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";

const src = new URL("./PREDICTED.json", import.meta.url).pathname;
const dest = process.env.OUTPUT_PREDICTED ?? "/output/PREDICTED.json";

if (existsSync(src)) {
  mkdirSync(dirname(dest), { recursive: true });
  copyFileSync(src, dest);
  console.log(`PREDICTED.json copied to ${dest}`);
} else {
  console.log("PREDICTED.json not present yet (bind step pending); dry-run only.");
}

// Live trading loop is started separately (src/bot.ts) with CT_API_KEY in env.
// Never commit API keys.
