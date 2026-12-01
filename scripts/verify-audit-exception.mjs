import { spawnSync } from "node:child_process";

// Permanent fail-closed npm audit policy.
// No temporary vulnerability exceptions.

function verifyAudit(label, args) {
  const result = spawnSync(
    "npm",
    ["audit", "--json", ...args],
    {
      encoding: "utf8",
      maxBuffer: 16 * 1024 * 1024
    }
  );

  if (result.error) throw result.error;

  if (!result.stdout?.trim()) {
    throw new Error(`${label}: Missing audit report`);
  }

  const report = JSON.parse(result.stdout);
  const counts = report.metadata?.vulnerabilities;

  if (
    result.status !== 0 ||
    report.error ||
    !counts ||
    counts.total !== 0 ||
    !report.vulnerabilities ||
    Object.keys(report.vulnerabilities).length !== 0
  ) {
    console.error(
      `STOP: ${label} audit failed`,
      counts ?? report.error
    );
    process.exit(1);
  }

  console.log(`${label}_AUDIT_CLEAN`);
}

verifyAudit("PRODUCTION", ["--omit=dev"]);
verifyAudit("FULL", []);

console.log("ZERO_VULNERABILITY_POLICY_PASS");
