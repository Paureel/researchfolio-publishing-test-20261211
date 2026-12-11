import { createServer } from 'node:http';
import { readFileSync, statSync, watch } from 'node:fs';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { artifactBytes, assessmentErrors, defaultRoot, dimensions, filterFindings, findingDetail, findingErrors, findingField, findingView, loadRegistry, profiles, relatedRecords, types } from './lib/registry.mjs';
import { assessmentSchema, findingSchema, parseJSON } from './lib/schema.mjs';

const publicFiles = new Map([
  ['/app.js', ['app.js', 'text/javascript']], ['/figures.js', ['figures.js', 'text/javascript']],
  ['/styles.css', ['styles.css', 'text/css']], ['/favicon.svg', ['favicon.svg', 'image/svg+xml']],
  ['/submit.txt', ['submit.txt', 'text/plain']],
]);
const pageShell = readFileSync(new URL('./public/index.html', import.meta.url), 'utf8');
function renderPage(title, content) {
  return pageShell.replace('<!-- page-title -->', title).replace('<!-- page-content -->', () => content);
}
const html = renderPage('ResearchFolio · Research discovery index', '<p class="empty">Loading the registry…</p>');
const legalPage = renderPage('Legal disclaimer · ResearchFolio', readFileSync(new URL('./public/legal.html', import.meta.url), 'utf8'));
const notFoundPage = renderPage('Page not found · ResearchFolio', '<div class="page-head"><h1>Page not found</h1><p>Check the address or return to the discovery index.</p></div><a class="button" href="/">Return to the index</a>');
const license = readFileSync(new URL('./LICENSE', import.meta.url));
const starterFinding = JSON.parse(readFileSync(new URL('./examples/finding.json', import.meta.url)));
const securityHeaders = {
  'Content-Security-Policy': "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'self'; form-action 'self'",
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'Cache-Control': 'no-store',
};

function send(request, response, status, contentType, data, headers = {}) {
  response.writeHead(status, { ...securityHeaders, ...headers, 'Content-Type': contentType, 'Content-Length': Buffer.byteLength(data) });
  response.end(request.method === 'HEAD' ? undefined : data);
}
const json = (request, response, status, data, headers) => send(request, response, status, 'application/json; charset=utf-8', JSON.stringify(data), headers);

async function readBundle(request) {
  if (!/^application\/json(?:\s*;|$)/i.test(request.headers['content-type'] ?? '')) throw Object.assign(new Error('Use application/json.'), { status: 415 });
  const maxBytes = 256 * 1024;
  if (Number(request.headers['content-length']) > maxBytes) throw Object.assign(new Error('Bundle exceeds 256 KiB.'), { status: 413 });
  const chunks = [];
  let length = 0;
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    length += chunk.length;
    if (length > maxBytes) {
      request.resume();
      throw Object.assign(new Error('Bundle exceeds 256 KiB.'), { status: 413 });
    }
    chunks.push(chunk);
  }
  try { return parseJSON(Buffer.concat(chunks)); }
  catch { throw Object.assign(new Error('The request does not contain valid JSON.'), { status: 400 }); }
}

function index(registry, query) {
  const active = [...registry.current.values()].filter(item => !['Withdrawn', 'Superseded'].includes(item.state));
  const records = active.map(record => findingView(record, registry));
  const distinct = field => [...new Set(records.flatMap(field))].sort((a, b) => a.localeCompare(b));
  const fields = [...new Map(distinct(item=>item.field).map(field=>[field.toLowerCase(),field])).values()];
  const sources = [...new Map(active.flatMap(record => record.sources).map(source => [source.id, source])).values()];
  const contributorIds = distinct(item => item.contributors.map(author => author.id));
  const countsByModality = Object.fromEntries(distinct(item => item.modality).map(modality => [modality, records.filter(item => item.modality === modality).length]));
  return {
    findings: filterFindings(records, query), total: active.length, countsByModality,
    counts: { sources: sources.length, contributors: contributorIds.length, reviews: records.filter(item => item.assessments.length).length, followups: records.filter(item => item.relationships?.length).length },
    facets: { fields, cancers: distinct(item => item.cancer ? [item.cancer] : []), modalities: Object.keys(countsByModality), types, targets: distinct(item => item.targets ?? []), sources, dimensions, assessmentStates: assessmentSchema.properties.state.enum },
  };
}

const detailPath = /^\/v1\/findings\/([a-z0-9][a-z0-9-]{1,63})(?:\/versions\/([1-9]\d{0,3}))?$/;
const artifactPath = /^\/artifacts\/([a-f0-9]{64})$/;
const webPath = /^\/(?:|about|activity|submit|review\/[a-z0-9-]+\/v[1-9]\d{0,3}|sources(?:\/[a-z0-9-]+)?|contributors(?:\/[a-z0-9-]+)?|findings\/[a-z0-9-]+(?:\/v\d+)?)\/?$/;

function directory(registry) {
  const findings = [...registry.current.values()].filter(item => !['Withdrawn', 'Superseded'].includes(item.state));
  const active = new Set(findings);
  const records = [...registry.versions.values()].flatMap(versions => [...versions.values()]);
  const archivedFindings = records.filter(record => !active.has(record))
    .map(({ id, version, title, createdAt, state, contributors, sources }) => ({
      id, version, title, createdAt, state, contributors,
      sources: sources.map(source => ({ id: source.id, version: source.version })),
    }))
    .sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
  const credits = [
    ...records.flatMap(record => record.contributors.map(author => [record.createdAt, author])),
    ...registry.assessments.map(event => [event.assessedAt, event.assessor]),
  ].sort(([left], [right]) => new Date(left) - new Date(right));
  const contributors = [...new Map(credits.map(([, author]) => [author.id, author])).values()];
  return { findings:findings.map(record=>({ ...record, field:findingField(record) })), archivedFindings, contributors, sourceVersions: [...registry.sourceVersions.values()], assessments: registry.assessments };
}

export function createApp({ root = defaultRoot } = {}) {
  loadRegistry(root);
  let watcher;
  let snapshot;
  let stamp;
  let expiresAt = 0;
  function stopWatching() {
    watcher?.close();
    watcher = undefined;
    snapshot = undefined;
  }
  try {
    watcher = watch(root, { recursive:true, persistent:false }, () => { snapshot = undefined; });
    watcher.on('error', stopWatching);
  } catch { stopWatching(); }
  let pendingRead;
  function readRegistry() {
    pendingRead ??= nextTurn().then(() => {
      if (!watcher) return loadRegistry(root);
      // The CLI changes the root directory when it obtains and releases its write lock.
      const { dev, ino, mtimeNs, ctimeNs } = statSync(root, { bigint:true });
      const currentStamp = `${dev}:${ino}:${mtimeNs}:${ctimeNs}`;
      if (!snapshot || stamp !== currentStamp || performance.now() >= expiresAt) {
        snapshot = loadRegistry(root);
        stamp = currentStamp;
        // Bound reuse even if the filesystem misses a change notification.
        expiresAt = performance.now() + 1000;
      }
      return snapshot;
    }).finally(() => { pendingRead = undefined; });
    return pendingRead;
  }
  const app = createServer(async (request, response) => {
    const reply = (status, data, headers) => json(request, response, status, data, headers);
    try {
      const url = new URL(request.url, 'http://localhost');
      const { pathname, searchParams } = url;
      const validatesFinding = pathname === '/v1/validate';
      const validatesAssessment = pathname === '/v1/validate-assessment';
      if ((validatesFinding || validatesAssessment) && request.method !== 'POST') {
        return reply(405, { error: 'Method not allowed.' }, { Allow: 'POST' });
      }
      if (validatesAssessment) {
        const candidate = await readBundle(request);
        const registry = await readRegistry();
        const errors = assessmentErrors(candidate, registry);
        if (!errors.length && registry.assessments.some(event => event.id === candidate.id)) errors.push('This assessment ID already exists.');
        return reply(errors.length ? 422 : 200, { valid: errors.length === 0, errors, related: [], integrity: 'A registry maintainer records this event after reviewing its provenance.' });
      }
      if (validatesFinding) {
        const candidate = await readBundle(request);
        const registry = await readRegistry();
        const errors = findingErrors(candidate, registry, { checkArtifacts: false });
        if (!errors.length && registry.versions.get(candidate.id)?.has(candidate.version)) errors.push('This finding version already exists.');
        return reply(errors.length ? 422 : 200, {
          valid: errors.length === 0, errors, related: errors.length ? [] : relatedRecords(candidate, registry),
          integrity: 'Public source evidence is checked for coverage and duplicate provenance. Reviewers assess the scientific evidence.',
        });
      }
      if (!['GET', 'HEAD'].includes(request.method)) return reply(405, { error: 'Method not allowed.' }, { Allow: 'GET, HEAD' });
      if (publicFiles.has(pathname)) {
        const [file, mediaType] = publicFiles.get(pathname);
        return send(request, response, 200, `${mediaType}; charset=utf-8`, readFileSync(new URL(`./public/${file}`, import.meta.url)));
      }
      if (pathname === '/v1/schemas') return reply(200, { finding: findingSchema, assessment: assessmentSchema, profiles });
      if (pathname === '/v1/schemas/finding.json') return reply(200, findingSchema);
      if (pathname === '/v1/schemas/assessment.json') return reply(200, assessmentSchema);
      if (pathname === '/v1/example') return reply(200, starterFinding);
      if (pathname === '/v1/findings') return reply(200, index(await readRegistry(), searchParams));
      if (pathname === '/v1/activity') {
        const registry = await readRegistry();
        const revisions = [...registry.versions.values()].flatMap(versions => [...versions.values()].filter(item=>item.version>1).map(item=>({ id:item.id, title:item.title, version:item.version, state:item.state, summary:item.revisionNote, date:item.createdAt, actor:item.contributors.map(author=>author.name).join(', ') })));
        const reviews = registry.assessments.map(event=>({ id:event.findingId, version:event.version, title:event.dimension, summary:event.basis, state:event.state, date:event.assessedAt, actor:event.assessor.name }));
        const followups = [...registry.current.values()].filter(item=>!['Withdrawn','Superseded'].includes(item.state) && item.relationships?.length).map(item=>({ id:item.id, title:item.title, version:item.version, state:item.type, summary:item.claim, date:item.createdAt, actor:item.contributors.map(author=>author.name).join(', ') }));
        return reply(200,{ events:[...revisions,...reviews,...followups].sort((a,b)=>new Date(b.date)-new Date(a.date)) });
      }
      if (pathname === '/v1/directory') return reply(200, directory(await readRegistry()));
      const detailMatch = pathname.match(detailPath);
      if (detailMatch) {
        const [, id, version] = detailMatch;
        const registry = await readRegistry();
        const record = version ? registry.versions.get(id)?.get(Number(version)) : registry.current.get(id);
        return record ? reply(200, findingDetail(record, registry)) : reply(404, { error: 'Finding or version not found.' });
      }
      const artifactMatch = pathname.match(artifactPath);
      if (artifactMatch) {
        const [, hash] = artifactMatch;
        const filename = searchParams.get('filename');
        const registry = await readRegistry();
        const accessible = [...registry.versions.entries()].filter(([id]) => registry.current.get(id).state !== 'Withdrawn');
        const artifact = accessible.flatMap(([, versions]) => [...versions.values()].flatMap(record => record.artifacts))
          .find(item => item.sha256 === hash && (filename === null || item.name === filename));
        if (!artifact) return reply(404, { error: 'Artifact not found.' });
        return send(request, response, 200, 'application/octet-stream', artifactBytes(root, hash), {
          'Content-Disposition': `attachment; filename="${artifact.name}"`, 'Content-Security-Policy': "default-src 'none'; sandbox",
        });
      }
      if (pathname === '/license.txt') return send(request, response, 200, 'text/plain; charset=utf-8', license);
      if (pathname === '/legal' || pathname === '/legal/') return send(request, response, 200, 'text/html; charset=utf-8', legalPage);
      if (webPath.test(pathname)) return send(request, response, 200, 'text/html; charset=utf-8', html);
      if (!/^\/(?:v1|artifacts)(?:\/|$)/.test(pathname) && !/\.[^/]+\/?$/.test(pathname) && request.headers.accept?.includes('text/html')) {
        return send(request, response, 404, 'text/html; charset=utf-8', notFoundPage, { Vary: 'Accept' });
      }
      return reply(404, { error: 'Page not found.' });
    } catch (error) {
      if (!error.status) console.error(error);
      if (!response.destroyed) reply(error.status ?? 500, { error: error.status ? error.message : 'Registry unavailable. Check the server log.' });
    }
  });
  app.once('close', stopWatching);
  return app;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const app = createApp();
  app.listen(Number(process.env.PORT ?? 4173), '127.0.0.1', () => {
    console.log(`ResearchFolio is available at http://127.0.0.1:${app.address().port}`);
  });
}
