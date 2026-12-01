# SaiU Timetable static JSON API

This directory is a **static, build-time API** published directly by GitHub Pages. There is no server, Flask/FastAPI app, Node runtime, database, or paid service behind these URLs. A GitHub Actions workflow fetches the public Google Sheets CSV, runs the same parsers as the PWA, validates the result, and commits only when the timetable data actually changes. `deploy.yml` then publishes the committed JSON like any other Pages asset.

Base URL:

```text
https://y-bow.github.io/SaiU-Timetable/api/
```

## Endpoints

| Endpoint | Contents |
| --- | --- |
| [`data.json`](https://y-bow.github.io/SaiU-Timetable/api/data.json) | All normalized class events, one flat array with school/program/year context on every record. |
| [`sections.json`](https://y-bow.github.io/SaiU-Timetable/api/sections.json) | School → program → year → section hierarchy, plus configured electives, mandatory courses and known rooms. |
| [`rooms.json`](https://y-bow.github.io/SaiU-Timetable/api/rooms.json) | Known rooms and the raw room-occupancy records used by Free Rooms. |
| [`teachers.json`](https://y-bow.github.io/SaiU-Timetable/api/teachers.json) | Canonical teacher identities, aliases, confirmation candidates and each teacher's class meetings. |
| [`courses.json`](https://y-bow.github.io/SaiU-Timetable/api/courses.json) | Canonical course IDs, display names, types, config IDs and the years/schools that use them. |
| [`metadata.json`](https://y-bow.github.io/SaiU-Timetable/api/metadata.json) | Version, snapshot time, counts, endpoint list and canonical data signature. |

Every file is a JSON object with `version: 1` and `source: "Google Sheets"`.

## Fetch examples

JavaScript:

```js
const BASE = 'https://y-bow.github.io/SaiU-Timetable/api/';

// Check the snapshot first; data_signature changes only when data changes.
const metadata = await fetch(`${BASE}metadata.json`, { cache: 'no-store' })
  .then((response) => {
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    return response.json();
  });

const data = await fetch(`${BASE}data.json`)
  .then((response) => {
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    return response.json();
  });

const mondayScds2 = data.classes.filter(
  (item) => item.schoolId === 'scds'
    && item.yearId === 'scds-2'
    && item.day === 'Monday'
);
```

Shell:

```sh
curl -fsSL https://y-bow.github.io/SaiU-Timetable/api/metadata.json
curl -fsSL https://y-bow.github.io/SaiU-Timetable/api/data.json \
  -o data.json
```

## Field reference

### `data.json`

`classes[]` records use these fields:

| Field | Type | Meaning |
| --- | --- | --- |
| `id` | string | Stable hash of the normalized event. |
| `schoolId`, `schoolName` | string | School identity and display name. |
| `programId`, `programName` | string/null | Program identity, when the school uses programs. |
| `yearId`, `yearLabel`, `yearLevel` | string/string/number | Year configuration identity and label. |
| `day` | string | `Monday`–`Friday`. |
| `subject`, `displayName` | string | Raw timetable subject and canonical display name, when available. |
| `faculty`, `room` | string | Normalized teacher and room text. These are empty for a grouped elective event whose choices are under `offerings[]`. |
| `section` | number/null | The class's own section marker, not the selected year section. |
| `startTime`, `endTime` | string | 24-hour `HH:MM`. |
| `courseId`, `courseName` | string/string | Canonical course ID from `course-normalizer.js`, and the canonical lab/course name when available. |
| `elective` | string/null | Elective config ID. Electives are **not** filtered by student selection. |
| `offerings[]` | array | Parallel same-slot elective choices (`faculty`, `room`, `section`) kept by the parser. Absent on flat classes. |
| `lab` | boolean | `true` for records merged from a configured lab tab. |
| `source` | string | `main` or a lab source ID such as `daa-lab`. |

`total_classes` is the length of `classes[]`.

### `sections.json`

`schools[]` contains `id`, `name`, `years[]` and `programs[]`. Program entries contain their own `years[]`. A year descriptor contains `id`, `label`, `level`, `parser`, `sections[]`, `mandatoryCourses[]`, `electives[]` and `rooms[]`. Elective descriptors include any configured offering `sections[]`. Sheet IDs, URLs and credentials are deliberately omitted.

### `rooms.json`

`rooms[]` contains `name`, `configured` and `occupancy[]` (`day`, `startTime`, `endTime`). `occupancy[]` at the top level is the equivalent flat list from `parseRoomOccupancy()`. It is global across schools because Free Rooms treats a room as occupied by any class.

### `teachers.json`

`teachers[]` contains `id` (canonical identity key), `name`, `aliases[]`, `searchText`, `classCount` and `classes[]`. Classes carry the normalized meeting plus `teacher`, `teachers[]`, `originalFaculty`, `aliases[]`, `canonicalId` and `contexts[]`. `candidates[]` lists low-confidence identity pairs that are intentionally **not** merged automatically.

### `courses.json`

`courses[]` contains `id` (canonical course slug), `display`, `types[]` (`mandatory`, `elective`, `lab`, `observed`), `configIds[]`, `schoolIds[]` and `yearIds[]`.

### `metadata.json`

| Field | Meaning |
| --- | --- |
| `version` | API schema version (`1`). |
| `source` | Always `Google Sheets`. |
| `last_updated` | ISO-8601 time of the last **data change commit**. It is not bumped on no-op checks. |
| `check_schedule` | The workflow cron expression (`*/15 * * * *`). |
| `data_signature` | SHA-256 over the canonical data payloads with volatile timestamps removed. This is the reliable cache key. |
| `total_classes`, `total_teachers`, `total_rooms`, `total_courses`, `elective_classes`, `lab_classes` | Snapshot counts. |
| `endpoints`, `endpoint_base` | Public URLs for this API. |

## Update behavior

- `.github/workflows/update-api.yml` runs every 15 minutes and on manual **Run workflow**.
- It fetches the public main sheet and all configured lab tabs, calls `parseCSV()` / `parseLabCSV()` / `recordsToAppClasses()` / `mergeTimelines()` / `buildTeacherIndex()`, then runs `scripts/validate-api.mjs`.
- If fetch, parse or validation fails, the job exits non-zero and **no JSON file is rewritten**.
- If the canonical `data_signature` is unchanged, the job writes nothing and creates no commit.
- If data changed, all six JSON files are rewritten, `last_updated` is stamped, and the workflow commits with `chore(api): update timetable data`. The push triggers the existing Pages deployment.
- `concurrency` prevents overlapping runs of this workflow; `cancel-in-progress: false` lets a running refresh finish. GitHub's scheduler itself is best-effort and can be delayed.

To check for a new snapshot, poll `metadata.json` and compare `data_signature` (or `last_updated`). Do not compare formatted JSON text: key order and whitespace are normalized by the generator but are not a version contract.

## Limitations

- This is a **static snapshot**, not a live query API. Data can be up to one scheduled interval plus GitHub deployment latency behind the source sheet.
- Only `GET` is supported. There are no query parameters, filtering endpoints, write endpoints, authentication, webhooks, or private-spreadsheet access.
- GitHub Pages serves these files with `Access-Control-Allow-Origin: *` for public assets, so browser `fetch()` from other origins works. Headers are set by GitHub Pages and **cannot be customized here**; do not rely on custom CORS, cache-control or authentication headers.
- GitHub Pages currently serves JSON with a public cache lifetime of about 600 seconds. Use a cache-busting query string and/or `{ cache: 'no-store' }` when a client must re-check immediately. Standard HTTP caching still applies.
- A client must download an entire endpoint; there is no pagination.
- The files contain only public timetable data. No API keys, credentials, private sheets, or `GITHUB_TOKEN` values are written into the JSON.

## Local generation

```sh
node scripts/generate-api.mjs
node scripts/validate-api.mjs
```

Offline fixtures (used by tests):

```sh
node scripts/generate-api.mjs \
  --main-csv /tmp/main.csv \
  --lab-csv daa-lab=/tmp/daa.csv \
  --output-dir /tmp/api-check
```

Both commands exit non-zero on any invalid or incomplete snapshot.
