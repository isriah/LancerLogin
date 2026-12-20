import { readFile } from "node:fs/promises";

const workflows = await Promise.all([".github/workflows/provision-template.yml", ".github/workflows/lancerlogin.yml"].map((path) => readFile(path, "utf8")));
const guide = await readFile("public-docs/index.md", "utf8");
const forbidden = ["workers.dev/", "account_id =", "database_id =", "api_token", "FRC", "RoboLancers"];
for (const value of forbidden) {
  if (workflows.some((workflow) => workflow.includes(value))) throw new Error(`Template configuration contains forbidden deployment value: ${value}`);
}
console.log("Template deployment configuration is sanitized and adopter-gated.");
if (!guide.includes("Start here") || !guide.includes("Screenshot coverage")) throw new Error("Public task-oriented guide is incomplete.");
