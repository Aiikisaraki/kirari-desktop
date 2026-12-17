// Run from the desktop checkout with an adjacent kirari-core, or pass its path.
const fs = require("node:fs");
const path = require("node:path");
const ts = require("typescript");
const core = path.resolve(process.argv[2] || path.join(__dirname, "../../kirari-core"));
const normalize = text => text.replace(/\r\n/g, "\n");
const shared = ["ownerState", "care", "environment", "relationship", "historyGap"];
for (const name of ["protocols", "delivery", "wakeup", "lifecycle", "replyPlan", "media", "incomingMedia", ...shared]) {
  const source = path.join(__dirname, shared.includes(name) ? "../electron" : "../electron/adapter", name + ".ts");
  const target = path.join(core, shared.includes(name) ? "src" : "src/bot", name + ".js");
  const input = normalize(fs.readFileSync(source, "utf8"))
    .replace("./ai/presence/presencePolicy", "./services/presence/presencePolicy");
  const result = ts.transpileModule(input, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  });
  if (normalize(result.outputText) !== normalize(fs.readFileSync(target, "utf8"))) {
    console.error("Protocol implementation differs:", target);
    process.exitCode = 1;
  } else {
    console.log("PASS", name);
  }
}
