/**
 * Shared static-API generation/validation core.
 *
 * All parsing is delegated to the app's real modules (loaded through
 * browser-modules.mjs). This file only:
 *   1. fetches the public Google Sheets CSV snapshots,
 *   2. calls the existing parsers/lab merger/teacher index,
 *   3. shapes deterministic JSON payloads,
 *   4. validates the payloads before anything is written.
 */

import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export const API_FILES = [
    'data.json',
    'sections.json',
    'rooms.json',
    'teachers.json',
    'courses.json',
    'metadata.json',
];

export const ENDPOINTS = API_FILES.map((file) => `https://y-bow.github.io/SaiU-Timetable/api/${file}`);

export const VOLATILE_FIELDS = ['last_updated'];

function stableStringify(value) {
    if (value === undefined) return undefined;
    if (value === null || typeof value !== 'object') return JSON.stringify(value);
    if (Array.isArray(value)) return `[${value.map((item) => stableStringify(item) ?? 'null').join(',')}]`;

    const keys = Object.keys(value).filter((key) => value[key] !== undefined).sort();
    return `{${keys.map((key) => `${JSON.stringify(key)}:${stableStringify(value[key])}`).join(',')}}`;
}

function parseStable(value) {
    return JSON.parse(stableStringify(value));
}

export function canonicalJson(value) {
    return `${JSON.stringify(parseStable(value), null, 2)}\n`;
}

function sha256(value) {
    return createHash('sha256').update(stableStringify(value)).digest('hex');
}

function hashId(value) {
    return sha256(value).slice(0, 16);
}

function normalizeText(value) {
    return String(value ?? '').replace(/\s+/g, ' ').trim();
}

function requiredText(value, field, errors, context) {
    const text = normalizeText(value);
    if (!text) errors.push(`${context}: missing ${field}`);
    return text;
}

function validateTime(time, field, errors, context, toMinutes) {
    const text = normalizeText(time);
    if (!/^\d{2}:\d{2}$/.test(text)) {
        errors.push(`${context}: invalid ${field} "${time}" (expected HH:MM)`);
        return NaN;
    }
    const minutes = toMinutes(text);
    if (!Number.isFinite(minutes) || minutes < 0 || minutes >= 24 * 60) {
        errors.push(`${context}: invalid ${field} "${time}"`);
        return NaN;
    }
    return minutes;
}

function validateClassRecord(record, errors, context, { WEEKDAYS, toMinutes }, { requireContext = true } = {}) {
    if (!record || typeof record !== 'object') {
        errors.push(`${context}: class record is not an object`);
        return;
    }
    if (requireContext) {
        requiredText(record.schoolId, 'schoolId', errors, context);
        requiredText(record.yearId, 'yearId', errors, context);
    }
    const day = requiredText(record.day, 'day', errors, context);
    if (day && !WEEKDAYS.includes(day)) errors.push(`${context}: invalid day "${day}"`);
    requiredText(record.subject, 'subject', errors, context);
    if (record.courseId == null || !normalizeText(record.courseId)) {
        errors.push(`${context}: missing courseId`);
    }
    const start = validateTime(record.startTime, 'startTime', errors, context, toMinutes);
    const end = validateTime(record.endTime, 'endTime', errors, context, toMinutes);
    if (Number.isFinite(start) && Number.isFinite(end) && end <= start) {
        errors.push(`${context}: endTime must be after startTime`);
    }
    if (record.elective) {
        requiredText(record.elective, 'elective', errors, context);
        if (record.offerings && !Array.isArray(record.offerings)) {
            errors.push(`${context}: offerings must be an array`);
        }
        for (const [index, offering] of (record.offerings || []).entries()) {
            if (!offering || typeof offering !== 'object') {
                errors.push(`${context}: offering ${index} is not an object`);
                continue;
            }
            if (offering.faculty == null || offering.room == null || offering.section == null) {
                errors.push(`${context}: offering ${index} missing faculty/room/section`);
            }
        }
    }
    if (record.lab === true) requiredText(record.source, 'source', errors, context);
}

function classEventKey(record) {
    return [
        record.schoolId,
        record.programId,
        record.yearId,
        record.day,
        record.startTime,
        record.endTime,
        normalizeText(record.subject),
        record.elective || '',
        record.lab ? 'lab' : 'main',
        record.source || '',
        record.faculty || '',
        record.room || '',
        record.section ?? '',
        stableStringify(record.offerings || null),
    ].join('\u001f');
}

/**
 * Validate every generated payload. Returns an array of human-readable errors;
 * an empty array means the snapshot is safe to publish.
 */
export function validatePayloads(payloads, modules, { includeMetadata = false } = {}) {
    const errors = [];
    const { WEEKDAYS, toMinutes } = modules.utils;
    const timeCtx = { WEEKDAYS, toMinutes };

    const data = payloads.data;
    if (!data || !Array.isArray(data.classes)) {
        errors.push('data.json: classes must be an array');
        return errors;
    }
    if (data.version !== 1) errors.push('data.json: version must be 1');
    if (data.source !== 'Google Sheets') errors.push('data.json: source must be "Google Sheets"');
    if (!data.classes.length) errors.push('data.json: classes must not be empty');
    if (data.total_classes !== data.classes.length) {
        errors.push(`data.json: total_classes ${data.total_classes} != ${data.classes.length}`);
    }

    const ids = new Set();
    const events = new Set();
    let electiveCount = 0;
    let labCount = 0;

    data.classes.forEach((record, index) => {
        const context = `data.json classes[${index}]`;
        validateClassRecord(record, errors, context, timeCtx);
        if (record.id) {
            if (ids.has(record.id)) errors.push(`${context}: duplicate class id ${record.id}`);
            ids.add(record.id);
        }
        const key = classEventKey(record);
        if (events.has(key)) errors.push(`${context}: duplicate timetable event`);
        events.add(key);
        if (record.elective) electiveCount += 1;
        if (record.lab === true) labCount += 1;
    });
    if (!electiveCount) errors.push('data.json: no elective events preserved');
    if (!labCount) errors.push('data.json: no lab events preserved');

    const sections = payloads.sections;
    if (!sections || !Array.isArray(sections.schools) || !sections.schools.length) {
        errors.push('sections.json: schools must be a non-empty array');
    } else {
        const schoolIds = new Set();
        const yearIds = new Set();
        for (const school of sections.schools) {
            if (!normalizeText(school?.id)) errors.push('sections.json: school missing id');
            if (schoolIds.has(school?.id)) errors.push(`sections.json: duplicate school ${school.id}`);
            schoolIds.add(school?.id);
            const years = [
                ...(school?.years || []),
                ...(school?.programs || []).flatMap((program) => program?.years || []),
            ];
            for (const year of years) {
                if (!normalizeText(year?.id)) errors.push(`sections.json: year missing id in ${school.id}`);
                if (yearIds.has(year?.id)) errors.push(`sections.json: duplicate year ${year.id}`);
                yearIds.add(year?.id);
                const sectionIds = (year?.sections || []).map((section) => String(section));
                if (new Set(sectionIds).size !== sectionIds.length) {
                    errors.push(`sections.json: duplicate sections in ${year.id}`);
                }
            }
        }
    }

    const rooms = payloads.rooms;
    if (!rooms || !Array.isArray(rooms.rooms) || !rooms.rooms.length) {
        errors.push('rooms.json: rooms must be a non-empty array');
    } else {
        const roomNames = new Set();
        rooms.rooms.forEach((room, index) => {
            const context = `rooms.json rooms[${index}]`;
            const name = requiredText(room?.name, 'name', errors, context);
            if (roomNames.has(name)) errors.push(`${context}: duplicate room ${name}`);
            roomNames.add(name);
            for (const [occIndex, occ] of (room?.occupancy || []).entries()) {
                const occContext = `${context}.occupancy[${occIndex}]`;
                const day = requiredText(occ?.day, 'day', errors, occContext);
                if (day && !WEEKDAYS.includes(day)) errors.push(`${occContext}: invalid day ${day}`);
                validateTime(occ?.startTime, 'startTime', errors, occContext, toMinutes);
                validateTime(occ?.endTime, 'endTime', errors, occContext, toMinutes);
            }
        });
    }
    if (!Array.isArray(rooms?.occupancy) || !rooms.occupancy.length) {
        errors.push('rooms.json: occupancy must be a non-empty array');
    } else {
        rooms.occupancy.forEach((occ, index) => {
            const context = `rooms.json occupancy[${index}]`;
            requiredText(occ?.room, 'room', errors, context);
            const day = requiredText(occ?.day, 'day', errors, context);
            if (day && !WEEKDAYS.includes(day)) errors.push(`${context}: invalid day ${day}`);
            validateTime(occ?.startTime, 'startTime', errors, context, toMinutes);
            validateTime(occ?.endTime, 'endTime', errors, context, toMinutes);
        });
    }

    const teachers = payloads.teachers;
    if (!teachers || !Array.isArray(teachers.teachers) || !teachers.teachers.length) {
        errors.push('teachers.json: teachers must be a non-empty array');
    } else {
        const teacherIds = new Set();
        teachers.teachers.forEach((teacher, index) => {
            const context = `teachers.json teachers[${index}]`;
            const id = requiredText(teacher?.id, 'id', errors, context);
            if (teacherIds.has(id)) errors.push(`${context}: duplicate teacher id ${id}`);
            teacherIds.add(id);
            requiredText(teacher?.name, 'name', errors, context);
            if (!Array.isArray(teacher?.classes)) errors.push(`${context}: classes must be an array`);
            (teacher?.classes || []).forEach((record, classIndex) => {
                validateClassRecord(record, errors, `${context}.classes[${classIndex}]`, timeCtx, {
                    requireContext: false,
                });
            });
        });
    }

    const courses = payloads.courses;
    if (!courses || !Array.isArray(courses.courses) || !courses.courses.length) {
        errors.push('courses.json: courses must be a non-empty array');
    } else {
        const courseIds = new Set();
        courses.courses.forEach((course, index) => {
            const context = `courses.json courses[${index}]`;
            const id = requiredText(course?.id, 'id', errors, context);
            if (courseIds.has(id)) errors.push(`${context}: duplicate course id ${id}`);
            courseIds.add(id);
            requiredText(course?.display, 'display', errors, context);
        });
    }

    if (includeMetadata) {
        const metadata = payloads.metadata;
        if (!metadata || metadata.version !== 1) errors.push('metadata.json: version must be 1');
        if (metadata?.source !== 'Google Sheets') {
            errors.push('metadata.json: source must be "Google Sheets"');
        }
        if (!normalizeText(metadata?.last_updated) || Number.isNaN(Date.parse(metadata.last_updated))) {
            errors.push('metadata.json: last_updated must be an ISO-8601 timestamp');
        }
        if (metadata?.total_classes !== data.classes.length) {
            errors.push(`metadata.json: total_classes ${metadata?.total_classes} != ${data.classes.length}`);
        }
    }

    return errors;
}

function schoolName(school) {
    return normalizeText(school.name || school.shortName || school.id);
}

function publicClass(record, context) {
    const offerings = Array.isArray(record.offerings) && record.offerings.length
        ? record.offerings.map((offering) => parseStable({
            section: offering.section ?? null,
            faculty: offering.faculty ?? '',
            room: offering.room ?? '',
        }))
        : undefined;

    const base = {
        schoolId: context.school.id,
        schoolName: schoolName(context.school),
        programId: context.program?.id ?? null,
        programName: context.program?.name ?? null,
        yearId: context.year.id,
        yearLabel: context.year.label,
        yearLevel: context.year.level,
        day: record.day,
        subject: normalizeText(record.subject),
        displayName: normalizeText(record.displayName || ''),
        faculty: normalizeText(record.faculty),
        room: normalizeText(record.room),
        section: record.section ?? null,
        startTime: record.startTime,
        endTime: record.endTime,
        courseId: record.courseId ?? null,
        courseName: normalizeText(record.course || ''),
        elective: record.elective ?? null,
        lab: record.lab === true,
        source: record.source || 'main',
    };
    if (offerings) base.offerings = offerings;
    base.id = hashId(base);
    return base;
}

function buildSectionsPayload(schoolsModule) {
    const schools = schoolsModule.SCHOOLS.map((school) => ({
        id: school.id,
        name: schoolName(school),
        years: (school.years || []).map((year) => yearDescriptor(year)),
        programs: (school.programs || []).map((program) => ({
            id: program.id,
            name: program.name || program.id,
            years: (program.years || []).map((year) => yearDescriptor(year)),
        })),
    }));

    return {
        version: 1,
        source: 'Google Sheets',
        schools,
    };
}

function yearDescriptor(year) {
    return {
        id: year.id,
        label: year.label || `Year ${year.level}`,
        level: year.level ?? null,
        parser: year.parser || 'grid',
        sections: (year.sections || []).map((section) => Number(section)),
        mandatoryCourses: (year.mandatoryCourses || []).map((name) => normalizeText(name)),
        electives: (year.electives || []).map((elective) => ({
            id: elective.id,
            label: elective.label,
            sections: (elective.sections || []).map((section) => ({
                id: section.id,
                label: section.label,
                section: section.section ?? null,
            })),
        })),
        rooms: (year.rooms || []).map((room) => normalizeText(room)),
    };
}

function buildRoomsPayload(occupancy, configuredRooms) {
    const byRoom = new Map();
    for (const room of configuredRooms) byRoom.set(room, []);
    for (const occ of occupancy) {
        const room = normalizeText(occ.room);
        if (!room) continue;
        if (!byRoom.has(room)) byRoom.set(room, []);
        byRoom.get(room).push({
            day: occ.day,
            startTime: occ.startTime,
            endTime: occ.endTime,
        });
    }

    const rooms = [...byRoom.entries()]
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([name, roomOccupancy]) => ({
            name,
            configured: configuredRooms.includes(name),
            occupancy: roomOccupancy.sort((a, b) => (
                a.day.localeCompare(b.day)
                || a.startTime.localeCompare(b.startTime)
                || a.endTime.localeCompare(b.endTime)
            )),
        }));

    return {
        version: 1,
        source: 'Google Sheets',
        roomCount: rooms.length,
        rooms,
        occupancy: parseStable(occupancy).sort((a, b) => (
            a.room.localeCompare(b.room)
            || a.day.localeCompare(b.day)
            || a.startTime.localeCompare(b.startTime)
            || a.endTime.localeCompare(b.endTime)
        )),
    };
}

function teacherPublicClass(record) {
    const base = {
        school: record.school ?? null,
        year: record.year ?? null,
        section: record.section ?? null,
        day: record.day,
        subject: normalizeText(record.subject || record.course || ''),
        faculty: normalizeText(record.faculty),
        room: normalizeText(record.room),
        startTime: record.startTime,
        endTime: record.endTime,
        courseId: record.courseId ?? null,
        courseName: normalizeText(record.course || ''),
        elective: record.elective ?? null,
        lab: record.lab === true,
        source: record.source || 'main',
        teacher: record.teacher,
        teachers: Array.isArray(record.teachers) ? record.teachers : [],
        originalFaculty: record.originalFaculty ?? record.faculty ?? '',
        aliases: Array.isArray(record.aliases) ? record.aliases : [],
        canonicalId: record.canonicalId ?? null,
        contexts: Array.isArray(record.contexts) ? record.contexts : [],
    };
    return base;
}

function buildTeachersPayload(modules, mainTexts, allLabClasses) {
    const { teacherFetch, teacherIndex } = modules;
    const all = [];
    // The raw teacher-centric parse is per source sheet. Lab classes are
    // stamped once, separately, so a shared main sheet never duplicates them.
    for (const text of new Set(mainTexts)) {
        all.push(...teacherFetch.gatherAllTimetables(text, []));
    }
    all.push(...teacherFetch.gatherAllTimetables('', allLabClasses));
    const built = teacherIndex.buildTeacherIndex(all);

    const teachers = built.order.map((key) => {
        const teacher = built.index.get(key);
        return {
            id: key,
            name: teacher.name,
            aliases: teacher.aliases || [],
            searchText: teacher.searchText || '',
            classCount: teacher.classes.length,
            classes: teacher.classes.map(teacherPublicClass).sort((a, b) => (
                String(a.day).localeCompare(String(b.day))
                || String(a.startTime).localeCompare(String(b.startTime))
                || String(a.endTime).localeCompare(String(b.endTime))
                || String(a.subject).localeCompare(String(b.subject))
                || String(a.room).localeCompare(String(b.room))
            )),
        };
    });

    return {
        version: 1,
        source: 'Google Sheets',
        totalTeachers: teachers.length,
        teachers,
        candidates: parseStable(built.candidates || []),
        stats: parseStable(built.stats || {}),
    };
}

function buildCoursesPayload(modules, descriptors, classes) {
    const { courseNormalizer } = modules;
    const byId = new Map();

    const ensure = (raw, schoolId, type, yearId = null, configId = null) => {
        const resolved = courseNormalizer.resolveCourse(raw, schoolId || null);
        if (!resolved || !resolved.canonical) return null;
        const id = resolved.canonical;
        const display = normalizeText(resolved.display || raw);
        const entry = byId.get(id) || {
            id,
            display,
            types: [],
            configIds: [],
            schoolIds: [],
            yearIds: [],
        };
        if (!entry.types.includes(type)) entry.types.push(type);
        if (schoolId && !entry.schoolIds.includes(schoolId)) entry.schoolIds.push(schoolId);
        if (yearId && !entry.yearIds.includes(yearId)) entry.yearIds.push(yearId);
        if (configId && !entry.configIds.includes(configId)) entry.configIds.push(configId);
        if (display.length > entry.display.length) entry.display = display;
        byId.set(id, entry);
        return entry;
    };

    for (const { school, year } of descriptors) {
        for (const name of year.mandatoryCourses || []) {
            ensure(name, school.id, 'mandatory', year.id);
        }
        for (const elective of year.electives || []) {
            ensure(elective.label, school.id, 'elective', year.id, elective.id);
        }
    }

    for (const source of [
        ...modules.labConfig.getYear2LabSources(),
        ...modules.labConfig.getYear1LabSources(),
    ]) {
        ensure(source.course, source.school, 'lab', source.yearId, source.source);
    }

    for (const record of classes) {
        if (!record.courseId) continue;
        const entry = byId.get(record.courseId) || {
            id: record.courseId,
            display: record.courseName || record.subject,
            types: [],
            configIds: [],
            schoolIds: [],
            yearIds: [],
        };
        if (!entry.types.includes('observed')) entry.types.push('observed');
        if (!entry.schoolIds.includes(record.schoolId)) entry.schoolIds.push(record.schoolId);
        if (!entry.yearIds.includes(record.yearId)) entry.yearIds.push(record.yearId);
        byId.set(record.courseId, entry);
    }

    const courses = [...byId.values()]
        .sort((a, b) => a.id.localeCompare(b.id))
        .map((entry) => ({
            id: entry.id,
            display: normalizeText(entry.display),
            types: entry.types.sort(),
            configIds: entry.configIds.sort(),
            schoolIds: entry.schoolIds.sort(),
            yearIds: entry.yearIds.sort(),
        }));

    return {
        version: 1,
        source: 'Google Sheets',
        totalCourses: courses.length,
        courses,
    };
}

function validateCsvText(text, label) {
    if (typeof text !== 'string' || !text.trim()) {
        throw new Error(`${label}: empty CSV response`);
    }
    if (/^\s*<\/?(html|!doctype)/i.test(text)) {
        throw new Error(`${label}: received HTML instead of CSV (consent or login page?)`);
    }
    return text.replace(/^\uFEFF/, '');
}

async function fetchCsv(url, label, { retries = 2 } = {}) {
    let lastError;
    for (let attempt = 0; attempt <= retries; attempt += 1) {
        try {
            const response = await fetch(url, { headers: { Accept: 'text/csv,text/plain;q=0.9,*/*;q=0.1' } });
            if (!response.ok) throw new Error(`HTTP ${response.status} ${response.statusText}`);
            const contentType = response.headers.get('content-type') || '';
            const text = await response.text();
            if (contentType && !/csv|plain|text/i.test(contentType) && /html|json/i.test(contentType)) {
                throw new Error(`unexpected content-type ${contentType}`);
            }
            return validateCsvText(text, label);
        } catch (error) {
            lastError = error;
            if (attempt < retries) await new Promise((resolve) => setTimeout(resolve, 500 * 2 ** attempt));
        }
    }
    throw new Error(`${label}: fetch failed — ${lastError?.message || lastError}`);
}

function parseCliOptions(argv) {
    const options = {
        outputDir: null,
        mainCsv: null,
        labCsv: new Map(),
        help: false,
    };
    for (let index = 0; index < argv.length; index += 1) {
        const arg = argv[index];
        if (arg === '--help' || arg === '-h') {
            options.help = true;
        } else if (arg === '--main-csv') {
            options.mainCsv = argv[++index];
        } else if (arg === '--lab-csv') {
            const value = argv[++index] || '';
            const separator = value.indexOf('=');
            if (separator < 1) throw new Error('--lab-csv expects <source-id>=<path>');
            options.labCsv.set(value.slice(0, separator), value.slice(separator + 1));
        } else if (arg === '--output-dir') {
            options.outputDir = argv[++index];
        } else {
            throw new Error(`unknown option: ${arg}`);
        }
    }
    if (!options.mainCsv && options.labCsv.size) {
        // Allowed: lab CSV fixtures with a live main sheet fetch would be
        // surprising, so require an explicit main fixture in that case.
        throw new Error('--lab-csv requires --main-csv');
    }
    return options;
}

/**
 * Build every payload in memory. Never touches the output directory.
 */
export async function buildApiPayloads(modules, options = {}) {
    const {
        schools: schoolModule,
        labConfig,
        parser,
        labParser,
    } = modules;

    const yearMap = schoolModule.buildYearMap();
    const descriptors = [];
    for (const [id, entry] of yearMap) {
        descriptors.push({ id, ...entry });
    }

    // All current configs share one spreadsheet, but resolve per year so a
    // future configuration change still uses each year's own source.
    const mainSources = new Map();
    for (const { year } of descriptors) {
        if (!year.sheetId) throw new Error(`${year.id}: no sheetId`);
        const gid = year.gid || '0';
        mainSources.set(`${year.sheetId}|${gid}`, {
            url: `https://docs.google.com/spreadsheets/d/${year.sheetId}/export?format=csv&gid=${gid}`,
        });
    }
    const mainTexts = new Map();
    for (const [key, source] of mainSources) {
        mainTexts.set(key, options.mainCsv
            ? validateCsvText(readFileSync(options.mainCsv, 'utf8'), 'main sheet fixture')
            : await fetchCsv(source.url, `main sheet ${key}`));
    }

    const allLabSources = [
        ...labConfig.getYear2LabSources(),
        ...labConfig.getYear1LabSources(),
    ];
    const labClassesByYear = new Map();
    const allLabClasses = [];

    for (const source of allLabSources) {
        let text = options.labCsv.get(source.source);
        if (text) {
            text = validateCsvText(readFileSync(text, 'utf8'), `lab ${source.source} fixture`);
        } else if (options.mainCsv) {
            throw new Error(`Missing --lab-csv fixture for ${source.source}`);
        } else {
            const url = labConfig.labSheetUrl(source);
            if (!url) throw new Error(`No URL for lab source ${source.source}`);
            text = await fetchCsv(url, `lab ${source.source}`);
        }

        const records = labParser.parseLabCSV(text, source);
        const classes = labParser.recordsToAppClasses(records, source, { yearId: source.yearId });
        if (!labClassesByYear.has(source.yearId)) labClassesByYear.set(source.yearId, []);
        labClassesByYear.get(source.yearId).push(...classes);
        allLabClasses.push(...classes);
    }

    const classes = [];
    const rawCounts = [];

    for (const descriptor of descriptors) {
        const { school, program, year } = descriptor;
        const mainText = mainTexts.get(`${year.sheetId}|${year.gid || '0'}`);
        const parsed = parser.parseCSV(
            mainText,
            year.parser || 'grid',
            year.mandatoryCourses || null,
            year.electives || null,
            year.rooms || null,
        );
        if (!parsed.length) throw new Error(`${year.id}: parser returned 0 classes`);

        const labs = labClassesByYear.get(year.id) || [];
        const merged = labParser.mergeTimelines(parsed, labs);
        if (merged.length < parsed.length) {
            throw new Error(`${year.id}: merge dropped ${parsed.length - merged.length} parsed classes`);
        }

        rawCounts.push({ yearId: year.id, parsed: parsed.length, labs: labs.length, merged: merged.length });
        for (const record of merged) {
            classes.push(publicClass(record, descriptor));
        }
    }

    classes.sort((a, b) => (
        a.schoolId.localeCompare(b.schoolId)
        || String(a.programId).localeCompare(String(b.programId))
        || a.yearId.localeCompare(b.yearId)
        || a.day.localeCompare(b.day)
        || a.startTime.localeCompare(b.startTime)
        || a.endTime.localeCompare(b.endTime)
        || a.subject.localeCompare(b.subject)
        || a.faculty.localeCompare(b.faculty)
        || a.room.localeCompare(b.room)
        || String(a.section).localeCompare(String(b.section))
        || String(a.elective).localeCompare(String(b.elective))
        || String(a.source).localeCompare(String(b.source))
    ));

    const occupancy = [...new Set(mainTexts.values())]
        .flatMap((text) => parser.parseRoomOccupancy(text))
        .map((record) => parseStable(record));
    const configuredRooms = [...new Set(
        descriptors.flatMap((entry) => (entry.year.rooms || []).map((room) => normalizeText(room))).filter(Boolean)
    )].sort();

    const data = {
        version: 1,
        source: 'Google Sheets',
        total_classes: classes.length,
        classes,
    };
    const sections = buildSectionsPayload(schoolModule);
    const rooms = buildRoomsPayload(occupancy, configuredRooms);
    const teachers = buildTeachersPayload(modules, [...new Set(mainTexts.values())], allLabClasses);
    const courses = buildCoursesPayload(modules, descriptors, classes);

    const payloads = { data, sections, rooms, teachers, courses };
    const errors = validatePayloads(payloads, modules);
    if (errors.length) {
        throw new Error(`Generated API failed validation:\n- ${errors.slice(0, 30).join('\n- ')}${errors.length > 30 ? `\n- ...and ${errors.length - 30} more` : ''}`);
    }

    const signature = `sha256:${sha256(payloads)}`;
    const metadata = {
        version: 1,
        source: 'Google Sheets',
        last_updated: new Date().toISOString(),
        check_schedule: '*/15 * * * *',
        endpoint_base: 'https://y-bow.github.io/SaiU-Timetable/api/',
        endpoints: ENDPOINTS,
        total_classes: data.total_classes,
        total_teachers: teachers.totalTeachers,
        total_rooms: rooms.roomCount,
        total_courses: courses.totalCourses,
        elective_classes: classes.filter((record) => record.elective).length,
        lab_classes: classes.filter((record) => record.lab).length,
        data_signature: signature,
        generator: {
            parser: 'js/data/parser.js',
            labParser: 'js/data/lab-parser.js',
            teacherIndex: 'js/data/teacher-index.js',
        },
    };

    return {
        payloads: { ...payloads, metadata },
        signature,
        stats: {
            mainTextBytes: [...new Set(mainTexts.values())].reduce((sum, text) => sum + text.length, 0),
            labClasses: allLabClasses.length,
            rawCounts,
        },
    };
}

/**
 * Compare a freshly built snapshot with the files on disk, ignoring volatile
 * metadata fields. Returns true when no committed JSON would change.
 */
export function isUnchanged(outputDir, payloads) {
    const metadataPath = join(outputDir, 'metadata.json');
    let previousSignature = null;
    try {
        previousSignature = JSON.parse(readFileSync(metadataPath, 'utf8')).data_signature;
    } catch {
        return false;
    }

    const candidate = {
        ...payloads,
        metadata: { ...payloads.metadata },
    };
    for (const field of VOLATILE_FIELDS) delete candidate.metadata[field];
    const previous = {};
    for (const file of API_FILES) {
        try {
            previous[file.replace(/\.json$/, '')] = JSON.parse(readFileSync(join(outputDir, file), 'utf8'));
        } catch {
            return false;
        }
    }
    delete previous.metadata.last_updated;

    return sha256(candidate) === sha256(previous) && previousSignature === payloads.metadata.data_signature;
}

/**
 * Atomically stage all JSON files, then rename them into place. Called only
 * after fetch, parse, build and validation have all succeeded.
 */
export function writePayloads(outputDir, payloads) {
    mkdirSync(outputDir, { recursive: true });
    const staged = [];
    try {
        for (const file of API_FILES) {
            if (payloads[file.replace(/\.json$/, '')] === undefined) {
                throw new Error(`Missing payload for ${file}`);
            }
            const finalPath = join(outputDir, file);
            const tempPath = join(outputDir, `.${file}.${process.pid}.tmp`);
            writeFileSync(tempPath, canonicalJson(payloads[file.replace(/\.json$/, '')]));
            staged.push([tempPath, finalPath]);
        }
        for (const [tempPath, finalPath] of staged) renameSync(tempPath, finalPath);
    } catch (error) {
        for (const [tempPath] of staged) {
            try { rmSync(tempPath, { force: true }); } catch { /* best effort */ }
        }
        throw error;
    }
}

/** Read and validate a generated API directory from disk. */
export function validateApiDirectory(outputDir, modules) {
    const payloads = {};
    for (const file of API_FILES) {
        const path = join(outputDir, file);
        try {
            payloads[file.replace(/\.json$/, '')] = JSON.parse(readFileSync(path, 'utf8'));
        } catch (error) {
            return [`${file}: ${error.message}`];
        }
    }
    return validatePayloads(payloads, modules, { includeMetadata: true });
}

export { parseCliOptions, fetchCsv, validateCsvText };
