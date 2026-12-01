/**
 * Node loader for the app's browser ES modules.
 *
 * The production modules import each other with build-version query strings
 * (`?v=BUILD_ID`), which browsers accept but Node cannot resolve. Existing test
 * harnesses solve this by copying the modules into a temp directory with those
 * suffixes stripped. This helper does the same for the API generator/validator
 * so both tools call the REAL parser, lab, course and teacher modules — no
 * replica parsing logic.
 */

import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));

const MODULES = [
    'js/core/config.js',
    'js/core/utils.js',
    'js/data/course-normalizer.js',
    'js/data/parser.js',
    'js/data/change-detector.js',
    'js/data/schools.js',
    'js/data/lab-config.js',
    'js/data/lab-parser.js',
    'js/data/teacher-identity.js',
    'js/data/teacher-index.js',
    'js/services/lab-fetch.js',
    'js/services/teacher-fetch.js',
];

function stripVersionQueries(source) {
    return source.replace(/\?v=[0-9A-Za-z_.-]+/g, '');
}

function memoryStorage() {
    const values = new Map();
    return {
        getItem: (key) => (values.has(String(key)) ? values.get(String(key)) : null),
        setItem: (key, value) => { values.set(String(key), String(value)); },
        removeItem: (key) => { values.delete(String(key)); },
        clear: () => { values.clear(); },
    };
}

/**
 * Copy the real browser modules into a temporary Node-resolvable tree and
 * import them. Returns the imported namespaces plus a cleanup function.
 */
export async function loadBrowserModules() {
    const dir = mkdtempSync(join(tmpdir(), 'saiu-api-modules-'));

    for (const rel of MODULES) {
        const dest = join(dir, rel);
        mkdirSync(dirname(dest), { recursive: true });
        writeFileSync(dest, stripVersionQueries(readFileSync(join(ROOT, rel), 'utf8')));
    }

    // config.js reads window.* at import time. supply empty globals so the
    // fallback values behave exactly as they do before app bootstrap.
    globalThis.window ??= {};
    globalThis.localStorage ??= memoryStorage();

    const load = (rel) => import(pathToFileURL(join(dir, rel)).href);

    const [
        config,
        utils,
        courseNormalizer,
        parser,
        changeDetector,
        schools,
        labConfig,
        labParser,
        teacherIdentity,
        teacherIndex,
        labFetch,
        teacherFetch,
    ] = await Promise.all([
        load('js/core/config.js'),
        load('js/core/utils.js'),
        load('js/data/course-normalizer.js'),
        load('js/data/parser.js'),
        load('js/data/change-detector.js'),
        load('js/data/schools.js'),
        load('js/data/lab-config.js'),
        load('js/data/lab-parser.js'),
        load('js/data/teacher-identity.js'),
        load('js/data/teacher-index.js'),
        load('js/services/lab-fetch.js'),
        load('js/services/teacher-fetch.js'),
    ]);

    const cleanup = () => {
        try { rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ }
    };

    return {
        root: ROOT,
        config,
        utils,
        courseNormalizer,
        parser,
        changeDetector,
        schools,
        labConfig,
        labParser,
        teacherIdentity,
        teacherIndex,
        labFetch,
        teacherFetch,
        cleanup,
    };
}
