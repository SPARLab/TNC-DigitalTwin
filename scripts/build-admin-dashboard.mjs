// Builds the Data-Pipeline monitoring dashboard into public/admin/ so the
// Digital Twin can serve it on the same origin at /login and /admin.
//
// Source stays in Data-Pipeline. Override the checkout with:
//   MONITORING_DASHBOARD_SOURCE_DIR=../Data-Pipeline/monitoring/dashboard
//
// `--if-missing` skips a rebuild when public/admin/index.html already exists.
// `--warn-on-failure` reports a failed build without failing the command, so a
// missing sibling checkout does not block Digital Twin development. Production
// `npm run build` reuses a committed public/admin bundle when the Data-Pipeline
// checkout is absent, and fails only if neither the source nor that bundle exists.
//
// The Azure Static Web App deploy still builds the same dashboard with the
// default `/` base. This script only produces the `/admin/` platform bundle.

import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const defaultSourceDir = path.resolve(repoRoot, '..', 'Data-Pipeline', 'monitoring', 'dashboard');
const outDir = path.join(repoRoot, 'public', 'admin');
const skipExistingBuild = process.argv.includes('--if-missing');
const warnOnFailure = process.argv.includes('--warn-on-failure');
const npmCmd = process.platform === 'win32' ? 'npm.cmd' : 'npm';

function run(command, args, cwd) {
  console.log(`  $ ${command} ${args.join(' ')}`);
  execFileSync(command, args, { cwd, stdio: 'inherit', shell: process.platform === 'win32' });
}

function resolveSourceDir() {
  const override = process.env.MONITORING_DASHBOARD_SOURCE_DIR?.trim();
  if (override) return path.resolve(repoRoot, override);
  return defaultSourceDir;
}

function buildAdminDashboard() {
  const sourceDir = resolveSourceDir();
  if (!existsSync(path.join(sourceDir, 'package.json'))) {
    if (existsSync(path.join(outDir, 'index.html'))) {
      console.warn(
        `Admin dashboard source not found at ${sourceDir}; using existing public/admin build.`,
      );
      return;
    }
    throw new Error(
      `Admin dashboard source not found at ${sourceDir}. Clone Data-Pipeline next to TNC-DigitalTwin or set MONITORING_DASHBOARD_SOURCE_DIR.`,
    );
  }

  console.log(`\nBuilding admin dashboard from ${sourceDir}`);
  if (!existsSync(path.join(sourceDir, 'node_modules'))) {
    run(npmCmd, ['ci', '--no-audit', '--no-fund'], sourceDir);
  }

  run(
    npmCmd,
    ['run', 'build', '--', '--base=/admin/', `--outDir=${outDir}`, '--emptyOutDir'],
    sourceDir,
  );
}

if (skipExistingBuild && existsSync(path.join(outDir, 'index.html'))) {
  console.log('Admin dashboard is already built; skipping (npm run build:admin rebuilds it).');
} else {
  try {
    buildAdminDashboard();
  } catch (error) {
    if (!warnOnFailure) throw error;
    console.warn('\nWarning: admin dashboard did not build; /login and /admin will be unavailable.');
    console.warn(error instanceof Error ? error.message : error);
  }
}
