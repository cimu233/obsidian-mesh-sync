const fs = require("node:fs");

const bundle = fs.readFileSync("main.js", "utf8");
const dynamicNodeImports = [...bundle.matchAll(/import\(["']node:[^"']+["']\)/g)].map((match) => match[0]);

if (dynamicNodeImports.length > 0) {
  console.error(JSON.stringify({ desktopBuiltins: "failed", dynamicNodeImports }));
  process.exit(1);
}

for (const moduleName of ["node:dgram", "node:net", "node:os"]) {
  if (!bundle.includes(`require("${moduleName}")`)) {
    console.error(JSON.stringify({ desktopBuiltins: "failed", missingGuardedRequire: moduleName }));
    process.exit(1);
  }
}

console.log(JSON.stringify({ desktopBuiltins: "ok" }));
