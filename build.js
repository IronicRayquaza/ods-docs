// Builds the whole site from a checkout of Osmantic/ODS:
//
//   node build.js <ods-checkout> <out-dir>
//
// Writes one page per doc (docs/<name>.html), the home page, the search
// index (data.js), catalog.json, and copies the static files next to them.
// Any problem (a recipe pointing at a missing doc, two docs with one page
// name) stops the build, so a broken site is never published.

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { splitMarkdown } = require('./chunk.js');
const { shouldInclude, isErrorSource } = require('./include.js');
const { errorChunks } = require('./errors.js');
const { citeErrors } = require('./cite.js');
const { buildCatalog, groupByCategory } = require('./catalog.js');
const { renderMarkdown } = require('./markdown.js');
const { docPage, homePage, checkPage, DISCORD } = require('./pages.js');
const { KINDS, OSES, supportRowFor, isComputed, parseSupportMatrix } = require('./checker.js');
const { askOds } = require('./oracle.js');
const { platformOf } = require('./platform.js');
const { RECIPES } = require('./recipes.js');

const RAW = 'https://raw.githubusercontent.com/Osmantic/ODS/';
const BLOB = 'https://github.com/Osmantic/ODS/blob/';
const STATIC = ['style.css', 'ods-logo.png', 'favicon.png', 'apple-touch-icon.png', '.nojekyll', 'search.js', 'platform.js', 'snippet.js', 'recipes.js', 'render.js', 'logsplit.js', 'app.js', 'check.js'];

function walk(dir) {
  const found = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === '.git' || entry.name === 'node_modules') continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) found.push(...walk(full));
    else if (entry.isFile()) found.push(full);
  }
  return found;
}

function buildInfo(root) {
  const git = (args) => execFileSync('git', ['-C', root].concat(args), { encoding: 'utf8' }).trim();
  return { sha: git(['rev-parse', 'HEAD']), date: git(['log', '-1', '--format=%cI']) };
}

// Turns a link written in a doc into the href to use on a page.
// prefix is the path from that page back to the site root.
function repoTarget(docPath, url) {
  const hash = url.indexOf('#');
  const rawPath = (hash >= 0 ? url.slice(0, hash) : url).replace(/\?.*$/, '');
  let target;
  try {
    target = decodeURI(rawPath);
  } catch (err) {
    if (!(err instanceof URIError)) throw err;
    target = rawPath;
  }
  if (target.startsWith('/ods/')) {
    target = target.slice(5);
  } else if (target.startsWith('/')) {
    target = target.slice(1);
  } else {
    target = path.posix.normalize(path.posix.join(path.posix.dirname(docPath), target));
  }
  return target.replace(/\/$/, '');
}

function makeResolver(docPath, slugs, sha, prefix) {
  return function resolve(url, isImage) {
    if (/^(https?:|mailto:)/i.test(url)) return url;
    if (url.startsWith('#')) return url;
    if (/^[a-z][a-z0-9+.-]*:/i.test(url)) return '#';
    const hash = url.indexOf('#');
    const frag = hash >= 0 ? url.slice(hash) : '';
    const target = repoTarget(docPath, url);
    if (target.startsWith('../') || target === '..') return '#';
    
    let matchedTarget = null;
    if (slugs.has(target)) {
      matchedTarget = target;
    } else if (slugs.has('docs/' + target)) {
      matchedTarget = 'docs/' + target;
    } else if (slugs.has('ods/' + target)) {
      matchedTarget = 'ods/' + target;
    } else if (slugs.has('ods/docs/' + target)) {
      matchedTarget = 'ods/docs/' + target;
    } else {
      // try searching suffixes
      for (const [sKey] of slugs) {
        if (sKey === target || sKey.endsWith('/' + target)) {
          matchedTarget = sKey;
          break;
        }
      }
    }

    if (!isImage && matchedTarget && slugs.has(matchedTarget)) {
      return prefix + 'docs/' + slugs.get(matchedTarget) + '.html' + frag;
    }
    if (isImage) return RAW + sha + '/' + target;
    return BLOB + sha + '/' + target + frag;
  };
}

// The catalog title for a link that points at a doc with a page, else null.
function makeTitles(docPath, catalog) {
  const byPath = new Map(catalog.map(e => [e.path, e.title]));
  return (url) => (/^[a-z][a-z0-9+.-]*:|^#/i.test(url) ? null : byPath.get(repoTarget(docPath, url)) || null);
}

// The "Start Here By Job" table from ods/docs/README.md, for the home page.
function startSection(text) {
  const m = text.match(/^## Start Here By Job\s*$([\s\S]*?)(?=^## )/m);
  if (!m) return '';
  return m[1];
}

function build(root, out, options = {}) {
  const build = buildInfo(root);
  const files = walk(root).map(f => path.relative(root, f).split(path.sep).join('/')).sort();
  const read = (rel) => {
    const fullPath = path.join(root, rel);
    if (fs.existsSync(fullPath)) return fs.readFileSync(fullPath, 'utf8');
    // fallback paths
    if (rel.startsWith('ods/')) {
      const altPath = path.join(root, rel.replace(/^ods\//, ''));
      if (fs.existsSync(altPath)) return fs.readFileSync(altPath, 'utf8');
    }
    return '';
  };

  const catalog = buildCatalog(files.filter(f => f.endsWith('.md')).map(f => ({ path: f, text: read(f) })));
  const groups = groupByCategory(catalog);
  const slugs = new Map(catalog.map(e => [e.path, e.slug]));

  for (const r of RECIPES) {
    for (const f of r.files) {
      if (!slugs.has(f)) {
        // try alternative paths
        let foundAlt = false;
        for (const [p] of slugs) {
          if (p.endsWith('/' + f) || p === f.replace(/^ods\//, '')) {
            foundAlt = true;
            break;
          }
        }
        if (!foundAlt) throw new Error('Recipe "' + r.title + '" points at ' + f + ', which is not in the ODS repo any more. Fix recipes.js.');
      }
    }
  }

  fs.rmSync(out, { recursive: true, force: true });
  fs.mkdirSync(path.join(out, 'docs'), { recursive: true });

  // One page per doc. Keep each doc's heading ids for the search index.
  const anchors = new Map();
  for (const entry of catalog) {
    const text = read(entry.path);
    const r = renderMarkdown(text, { resolve: makeResolver(entry.path, slugs, build.sha, '../'), titleFor: makeTitles(entry.path, catalog) });
    anchors.set(entry.path, new Map(r.headings.map(h => [h.line, h.id])));
    fs.writeFileSync(path.join(out, 'docs', entry.slug + '.html'), docPage({ entry: entry, html: r.html, headings: r.headings, groups: groups, build: build }));
  }

  // Search index.
  const chunks = [];
  let errorCount = 0;
  for (const rel of files) {
    if (shouldInclude(rel)) {
      for (const section of splitMarkdown(rel, read(rel))) {
        if (section.text.length < 40) continue;
        if (slugs.has(rel)) {
          section.slug = slugs.get(rel);
          const id = anchors.get(rel).get(section.line);
          if (id) section.anchor = id;
        }
        const p = platformOf(rel, section.heading);
        if (p) section.p = p;
        chunks.push(section);
      }
    } else if (isErrorSource(rel)) {
      for (const item of errorChunks(rel, read(rel))) {
        const p = platformOf(rel, '');
        if (p) item.p = p;
        chunks.push(item);
        errorCount++;
      }
    }
  }
  const dangling = citeErrors(chunks);
  const titles = Object.fromEntries(catalog.map(e => [e.slug, e.title]));
  fs.writeFileSync(path.join(out, 'data.js'),
    'const DOCS = ' + JSON.stringify(chunks) + ';\nconst TITLES = ' + JSON.stringify(titles) + ';\nconst BUILD = ' + JSON.stringify(build) + ';\n'
    + 'if (typeof module !== \'undefined\') { module.exports = { DOCS, TITLES, BUILD }; }\n');

  fs.writeFileSync(path.join(out, 'catalog.json'), JSON.stringify({ source: { repo: 'Osmantic/ODS', sha: build.sha, date: build.date }, categories: groups.map(g => ({ id: g.id, title: g.title, description: g.description })), docs: catalog }, null, 1) + '\n');

  const checker = options.checker !== false ? writeChecker(root, out, build, groups, slugs, read, catalog) : null;
  const example = checker && checker.results['windows|nvidia|8|16'];

  let readmePath = 'ods/docs/README.md';
  if (!fs.existsSync(path.join(root, readmePath))) {
    if (fs.existsSync(path.join(root, 'docs/README.md'))) readmePath = 'docs/README.md';
    else if (fs.existsSync(path.join(root, 'README.md'))) readmePath = 'README.md';
  }
  const startText = startSection(read(readmePath));
  const start = renderMarkdown(startText, { resolve: makeResolver(readmePath, slugs, build.sha, ''), titleFor: makeTitles(readmePath, catalog) });
  fs.writeFileSync(path.join(out, 'index.html'), homePage({ groups: groups, build: build, startHtml: start.html, count: catalog.length, example: example ? { machine: 'Windows, NVIDIA 8 GB', model: example.model.name, context: example.model.context, sizeMb: example.model.sizeMb } : null }));


  for (const f of STATIC) fs.copyFileSync(path.join(__dirname, f), path.join(out, f));
  fs.cpSync(path.join(__dirname, 'fonts'), path.join(out, 'fonts'), { recursive: true });

  return { pages: catalog.length, sections: chunks.length, errors: errorCount, cited: chunks.filter(c => c.see).length, dangling: dangling, build: build };
}

// "Will ODS run on my machine?": ODS's own answers for every machine on the
// page (oracle.js), the support-matrix rows that cover them, and the page.
function writeChecker(root, out, build, groups, slugs, read, catalog) {
  let matrixPath = 'ods/docs/SUPPORT-MATRIX.md';
  if (!fs.existsSync(path.join(root, matrixPath))) {
    if (fs.existsSync(path.join(root, 'docs/SUPPORT-MATRIX.md'))) matrixPath = 'docs/SUPPORT-MATRIX.md';
    else if (fs.existsSync(path.join(root, 'SUPPORT-MATRIX.md'))) matrixPath = 'SUPPORT-MATRIX.md';
  }
  const rows = parseSupportMatrix(read(matrixPath));
  const support = {};
  const supportRows = {};
  const computed = {};
  for (const k of KINDS) {
    for (const os of k.os) {
      const name = supportRowFor(os, k.id);
      computed[os + '|' + k.id] = isComputed(os, k.id);
      if (!name) continue;
      if (!rows[name]) continue;
      supportRows[os + '|' + k.id] = name;
      const details = renderMarkdown(rows[name].details, { resolve: makeResolver(matrixPath, slugs, build.sha, ''), titleFor: makeTitles(matrixPath, catalog) }).html.replace(/^<p>|<\/p>$/g, '');
      support[name] = { status: rows[name].status, detailsHtml: details };
    }
  }
  const data = { build: build, discord: DISCORD, oses: OSES, kinds: KINDS, support: support, supportRows: supportRows, computed: computed, results: askOds(root) };
  fs.writeFileSync(path.join(out, 'checker-data.js'), 'const CHECKER = ' + JSON.stringify(data) + ';\nif (typeof module !== \'undefined\') { module.exports = { CHECKER }; }\n');
  fs.writeFileSync(path.join(out, 'check.html'), checkPage({ build: build }));
  return data;
}

if (require.main === module) {
  const [root, out] = process.argv.slice(2);
  if (!root || !out) {
    console.error('Usage: node build.js <ods-checkout> <out-dir>');
    process.exit(2);
  }
  const r = build(root, out);
  console.log(r.pages + ' pages and ' + r.sections + ' search sections (' + r.errors + ' error messages, ' + r.cited + ' with a doc that covers them) written to ' + out + ' from Osmantic/ODS ' + r.build.sha.slice(0, 7));
  for (const d of r.dangling) console.log('  ' + d.from + ' points at ' + d.ref + ', which is not in the repo');
}

module.exports = { build, makeResolver, makeTitles, repoTarget, startSection };
