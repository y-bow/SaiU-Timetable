/**
 * Generate the static JSON API consumed from GitHub Pages.
 *
 * Usage:
 *   node scripts/generate-api.mjs
 *   node scripts/generate-api.mjs --output-dir /tmp/api-check
 *
 * Local/offline fixtures (used by tests):
 *   node scripts/generate-api.mjs \
 *     --main-csv /tmp/main.csv \
 *     --lab-csv daa-lab=/tmp/daa.csv \
 *     --output-dir /tmp/api-check
 *
 * The generator fetches public CSV snapshots, calls the existing parsers,
 * validates the result, and only writes JSON files when the canonical data
 * signature changes. A failed fetch/parse/validation leaves all existing files
 * untouched.
 */

import { join } from 'node:path';

import { loadBrowserModules } from './lib/browser-modules.mjs';
import {
    buildApiPayloads,
    isUnchanged,
    parseCliOptions,
    writePayloads,
} from './lib/api-core.mjs';

const HELP = `Generate static API files from the public Google Sheets timetable.

Options:
  --output-dir <dir>       Directory to write (default: <repo>/api)
  --main-csv <path>        Use a local main-sheet CSV fixture instead of network
  --lab-csv <id>=<path>    Use a local lab CSV fixture (repeatable; requires --main-csv)
  -h, --help               Show this help
`;

async function main() {
    const options = parseCliOptions(process.argv.slice(2));
    if (options.help) {
        process.stdout.write(HELP);
        return;
    }

    const modules = await loadBrowserModules();
    try {
        const outputDir = options.outputDir || join(modules.root, 'api');
        const built = await buildApiPayloads(modules, {
            mainCsv: options.mainCsv,
            labCsv: options.labCsv,
        });

        if (isUnchanged(outputDir, built.payloads)) {
            process.stdout.write(
                `API unchanged (${built.stats.mainTextBytes} main CSV bytes, ` +
                `${built.payloads.data.total_classes} classes, ${built.signature})\n`
            );
            return;
        }

        writePayloads(outputDir, built.payloads);
        process.stdout.write(
            `API written to ${outputDir} (${built.payloads.data.total_classes} classes, ` +
            `${built.signature})\n`
        );
    } finally {
        modules.cleanup();
    }
}

main().catch((error) => {
    if (process.env.DEBUG) console.error(error);
    console.error(`[generate-api] ${error?.message || error}`);
    process.exitCode = 1;
});
