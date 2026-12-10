// Regenerate web/mix/tools.schema.json from the tool registry: node tests/export_tool_schemas.mjs
import { writeFileSync } from "node:fs";
const { MixTools } = await import(new URL("../web/mix/tools.js", import.meta.url));
const tools = new MixTools(new EventTarget());
writeFileSync(new URL("../web/mix/tools.schema.json", import.meta.url), JSON.stringify(tools.list(), null, 2) + "\n");
console.log(`Wrote ${tools.list().length} tool schemas`);
