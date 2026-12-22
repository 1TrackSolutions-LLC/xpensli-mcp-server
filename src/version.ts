/**
 * The package version, read from package.json at runtime so the version the
 * server reports can never drift from the published one.
 *
 * `../package.json` resolves to the package root both from `src/` (tsx, tests)
 * and from `dist/` (the built and published server). npm always includes
 * package.json in a published tarball.
 */
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const pkg = require("../package.json") as { name: string; version: string };

export const PACKAGE_NAME: string = pkg.name;
export const VERSION: string = pkg.version;
