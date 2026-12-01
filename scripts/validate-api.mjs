/**
 * Validate the generated static API files without network access.
 *
 * Usage: node scripts/validate-api.mjs [--output-dir <dir>]
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { loadBrowserModules } from './lib/browser-modules.mjs';
import { validateApiDirectory } from './lib/api-core.mjs';

function parseOutputDir(argv) {
    let outputDir = null;
    for (let index = 0; index < argv.length; index += 1) {
        if (argv[index] === '--output-dir') {
            outputDir = argv[++index];
        } else if (argv[index] === '--help' || argv[index] === '-h') {
            process.stdout.write('Validate static API JSON files.\n\nUsage: node scripts/validate-api.mjs [--output-dir <dir>]\n');
            return { help: true, outputDir: null };
        } else {
            throw new Error(`unknown option: ${argv[index]}`);
        }
    }
    return { help: false, outputDir };
}

async function main() {
    const parsed = parseOutputDir(process.argv.slice(2));
    if (parsed.help) return;

    const modules = await loadBrowserModules();
    try {
        const outputDir = parsed.outputDir || join(modules.root, 'api');
        const errors = validateApiDirectory(outputDir, modules);
        if (errors.length) {
            console.error(`[validate-api] ${errors.length} error(s):`);
            for (const error of errors) console.error(`  - ${error}`);
            process.exitCode = 1;
            return;
        }

        const metadata = JSON.parse(readFileSync(join(outputDir, 'metadata.json'), 'utf8'));
        process.stdout.write(
            `API valid: ${metadata.total_classes} classes, ${metadata.total_teachers} teachers, ` +
            `${metadata.total_rooms} rooms, ${metadata.total_courses} courses ` +
            `(signature ${metadata.data_signature})\n`
        );
    } finally {
        modules.cleanup();
    }
}

main().catch((error) => {
    console.error(`[validate-api] ${error?.message || error}`);
    process.exitCode = 1;
});
