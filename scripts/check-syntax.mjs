import { readFile } from "node:fs/promises";
import { Script } from "node:vm";

const files = [
  "index.html",
  "marketplace.html",
  "pvz.html",
  "seller.html",
  "config.js",
  "is/seller.js."
];

let checked = 0;
const failures = [];

for (const path of files) {
  let source;
  try {
    source = await readFile(new URL("../" + path, import.meta.url), "utf8");
  } catch (error) {
    failures.push(path + ": cannot read file (" + error.message + ")");
    continue;
  }

  if (path.endsWith(".html")) {
    const scriptTag = /<script\\b([^>]*)>([\\s\\S]*?)<\\/script\\s*>/gi;
    let match;
    let inlineIndex = 0;
    while ((match = scriptTag.exec(source))) {
      const attributes = match[1] || "";
      const code = match[2] || "";
      if (/\\bsrc\\s*=/.test(attributes) || !code.trim()) continue;
      const type = (attributes.match(/\\btype\\s*=\\s*["']([^"']+)["']/i) || [])[1] || "text/javascript";
      if (!/^(text|application)\\/(javascript|ecmascript)$|^module$/i.test(type)) continue;
      inlineIndex += 1;
      try {
        new Script(code, { filename: path + ":inline-" + inlineIndex });
        checked += 1;
      } catch (error) {
        failures.push(path + ":inline-" + inlineIndex + ": " + error.message);
      }
    }
  } else {
    try {
      new Script(source, { filename: path });
      checked += 1;
    } catch (error) {
      failures.push(path + ": " + error.message);
    }
  }
}

console.log("Checked " + checked + " JavaScript source block(s).");
if (failures.length) {
  for (const failure of failures) console.error("FAIL " + failure);
  process.exitCode = 1;
} else {
  console.log("JavaScript syntax checks passed.");
}
