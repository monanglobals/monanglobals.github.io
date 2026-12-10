#!/usr/bin/env node
// The M1 test status page (decision D2 in docs/analysis/04-replan.md): writes the static site of a synthetic company
// in one of three states, in the Statuspage v2 summary format the radar reads (`statuspage-v1`).
//
//   node tools/test-status-page/set-state.mjs operational|outage|resolved [--out <dir>] [--at <ISO time>]
//
// - operational: every component operational, no incident.
// - outage: "Payments API" in major_outage and one ongoing critical incident, named after the minute it starts.
// - resolved: the same incident (read from the current summary in <dir>) resolved, with `resolved_at`, and every
//   component operational again. Only valid right after `outage`, or again on the `resolved` it wrote.
//
// The output is a function of the state, the time (`--at`, the current time by default) and, for `resolved`, the
// current summary: the same arguments write the same bytes. `--out` defaults to the `site` folder next to this script.
//
// Idempotent for a repeated `outage` or `resolved`: when the current summary is exactly what this script wrote for
// that state (an ongoing outage, or its incident resolved), it is kept byte for byte, whatever `--at` says. A rerun of
// the publish workflow after a failed publish then writes nothing new and succeeds.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const STATES = ['operational', 'outage', 'resolved'];
const PAGE = { id: 'gradar-m1-test', name: 'G-Radar M1 Test Company', time_zone: 'Etc/UTC' };
const COMPONENTS = [
  { id: 'payments-api', name: 'Payments API', position: 1 },
  { id: 'pix', name: 'Pix', position: 2 },
];
const AFFECTED = 'payments-api';
const CREATED = '2026-12-09T00:00:00.000Z';

function fail(message) {
  process.stderr.write(`set-state: ${message}\n`);
  process.exit(2);
}

function parseArgs(argv) {
  const [state, ...rest] = argv;
  if (!STATES.includes(state)) fail(`the state must be one of ${STATES.join(', ')}`);
  let out = join(dirname(fileURLToPath(import.meta.url)), 'site');
  let at = new Date();
  for (let i = 0; i < rest.length; i += 2) {
    const [flag, value] = [rest[i], rest[i + 1]];
    if (value === undefined) fail(`${flag} needs a value`);
    if (flag === '--out') out = value;
    else if (flag === '--at') at = new Date(value);
    else fail(`unknown option ${flag}`);
  }
  if (Number.isNaN(at.getTime())) fail('--at must be an ISO time');
  // Whole seconds: what a provider publishes, and stable across runs.
  return { state, out, at: new Date(Math.floor(at.getTime() / 1000) * 1000).toISOString() };
}

const summaryPath = (out) => join(out, 'api', 'v2', 'summary.json');

/** The current summary, its text and parsed value, or null when there is none or it is not JSON. */
function current(out) {
  try {
    const text = readFileSync(summaryPath(out), 'utf8');
    return { text, summary: JSON.parse(text) };
  } catch {
    return null;
  }
}

const incidentsOf = (summary) => (Array.isArray(summary?.incidents) ? summary.incidents : []);
const serialize = (summary) => `${JSON.stringify(summary, null, 2)}\n`;

/**
 * The current summary when it already is `state` as this script writes it: the same bytes the script would have
 * written at that state's own time. Anything else, edited by hand or another state, is not reused.
 */
function unchanged(state, now) {
  if (now === null || (state !== 'outage' && state !== 'resolved')) return null;
  const incidents = incidentsOf(now.summary);
  const [only] = incidents;
  if (incidents.length !== 1 || typeof only?.id !== 'string' || typeof only.started_at !== 'string')
    return null;
  let expected = null;
  if (state === 'outage' && only.status === 'investigating') expected = outageSummary(only.started_at);
  if (state === 'resolved' && only.status === 'resolved' && typeof only.resolved_at === 'string')
    expected = resolvedSummary(only, only.resolved_at);
  return expected !== null && serialize(expected) === now.text ? now.summary : null;
}

function ongoingIncident(now) {
  if (now === null) fail('resolved needs the current summary of an outage');
  const ongoing = incidentsOf(now.summary).find((i) => i.status !== 'resolved');
  if (!ongoing) fail('resolved needs an ongoing incident: set outage first');
  return ongoing;
}

function incident(id, startedAt, at, resolved) {
  const status = resolved ? 'resolved' : 'investigating';
  const body = resolved
    ? 'The Payments API is back. This was a test of the G-Radar alert path.'
    : 'The Payments API is unavailable. This is a test of the G-Radar alert path.';
  return {
    id,
    name: 'Payments API unavailable (G-Radar M1 test)',
    status,
    impact: 'critical',
    created_at: startedAt,
    updated_at: at,
    started_at: startedAt,
    resolved_at: resolved ? at : null,
    monitoring_at: null,
    shortlink: '',
    page_id: PAGE.id,
    components: [],
    incident_updates: [
      { id: `${id}-${status}`, status, body, created_at: at, updated_at: at, display_at: at },
    ],
  };
}

const outageSummary = (at) =>
  summaryOf('outage', at, [incident(`m1-${at.replace(/[-:]/g, '').slice(0, 13)}`, at, at, false)]);
const resolvedSummary = (ongoing, at) =>
  summaryOf('resolved', at, [incident(ongoing.id, ongoing.started_at, at, true)]);

function summaryFor(state, at, out) {
  const now = current(out);
  const same = unchanged(state, now);
  if (same !== null) return same;
  if (state === 'operational') return summaryOf(state, at, []);
  if (state === 'outage') return outageSummary(at);
  return resolvedSummary(ongoingIncident(now), at);
}

function summaryOf(state, at, incidents) {
  const down = state === 'outage';
  return {
    page: { ...PAGE, url: '', updated_at: at },
    components: COMPONENTS.map((c) => ({
      id: c.id,
      name: c.name,
      status: down && c.id === AFFECTED ? 'major_outage' : 'operational',
      created_at: CREATED,
      // Only the component this test moves changes its time; the other one stays as it was.
      updated_at: c.id === AFFECTED ? at : CREATED,
      position: c.position,
      description: null,
      showcase: true,
      group_id: null,
      page_id: PAGE.id,
      group: false,
      only_show_if_degraded: false,
    })),
    incidents,
    scheduled_maintenances: [],
    status: down
      ? { indicator: 'critical', description: 'Major System Outage' }
      : { indicator: 'none', description: 'All Systems Operational' },
  };
}

const escape = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

function statusHtml(summary) {
  const rows = summary.components
    .map(
      (c) =>
        `      <li>${escape(c.name)}: ${c.status === 'operational' ? 'Operational' : 'Major outage'}</li>`,
    )
    .join('\n');
  const notices = summary.incidents
    .map((i) => `    <p>${escape(i.name)}: ${escape(i.status)} (updated ${escape(i.updated_at)})</p>`)
    .join('\n');
  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <title>${escape(PAGE.name)} status</title>
  </head>
  <body>
    <h1>${escape(summary.status.description)}</h1>
    <ul>
${rows}
    </ul>
${notices}
    <p>A synthetic page for testing the G-Radar alert path. Machine readable: <a href="/api/v2/summary.json">summary</a>.</p>
  </body>
</html>
`;
}

const HOME = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <title>${PAGE.name}</title>
  </head>
  <body>
    <h1>${PAGE.name}</h1>
    <p>A synthetic company that exists only to test the G-Radar alert path. It offers no product or service.</p>
    <p><a href="/status.html">Status</a></p>
  </body>
</html>
`;

const { state, out, at } = parseArgs(process.argv.slice(2));
const summary = summaryFor(state, at, out);
mkdirSync(join(out, 'api', 'v2'), { recursive: true });
writeFileSync(summaryPath(out), serialize(summary));
writeFileSync(join(out, 'status.html'), statusHtml(summary));
writeFileSync(join(out, 'index.html'), HOME);
process.stdout.write(`${state} at ${summary.page.updated_at}: ${summaryPath(out)}\n`);
