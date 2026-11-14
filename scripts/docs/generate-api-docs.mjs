#!/usr/bin/env node
/**
 * Generate the API reference (docs/api/) from the type declarations in dist/.
 *
 * One page for each entry point of `exports` in package.json that has types.
 * A page lists each exported name with its TSDoc comment and its declaration.
 * The script reads the built `.d.ts` files, so the reference describes the
 * types that the package contains.
 * Run: npm run docs:api (the command also formats the pages with oxfmt)
 */
import fs from 'node:fs';
import path from 'node:path';
import { parseSync } from 'oxc-parser';

const root = path.resolve(import.meta.dirname, '../..');
/** The output directory. A test passes another directory as the first argument. */
const outDir = path.resolve(process.argv[2] ?? path.join(root, 'docs', 'api'));
const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));

/** The sections of a page, in order, by the node type of a declaration. */
const SECTIONS = [
  { title: 'Functions', types: ['TSDeclareFunction'] },
  { title: 'Classes', types: ['ClassDeclaration'] },
  { title: 'Constants', types: ['VariableDeclaration'] },
  { title: 'Interfaces', types: ['TSInterfaceDeclaration'] },
  { title: 'Type aliases', types: ['TSTypeAliasDeclaration', 'TSEnumDeclaration'] },
];

const DECLARATION_TYPES = new Set(SECTIONS.flatMap((section) => section.types));

/** @type {Map<string, ReturnType<typeof readModule>>} */
const modules = new Map();

function entryPoints() {
  return Object.entries(pkg.exports)
    .filter(([, target]) => typeof target === 'object' && typeof target.types === 'string')
    .map(([subpath, target]) => ({
      specifier: subpath === '.' ? pkg.name : `${pkg.name}/${subpath.slice(2)}`,
      file: path.join(root, target.types),
    }));
}

function loadModule(file) {
  let found = modules.get(file);
  if (found === undefined) {
    found = readModule(file);
    modules.set(file, found);
  }
  return found;
}

/** The declarations, imports and exports of one `.d.ts` file. */
function readModule(file) {
  const source = fs.readFileSync(file, 'utf8');
  const parsed = parseSync(file, source);
  if (parsed.errors.length > 0) {
    throw new Error(`${file} does not parse: ${parsed.errors[0].message}`);
  }
  const docs = parsed.comments.filter(
    (comment) => comment.type === 'Block' && comment.value.startsWith('*'),
  );
  const found = {
    file,
    declarations: new Map(),
    imports: new Map(),
    exports: new Map(),
    stars: [],
  };
  for (const statement of parsed.program.body) {
    readStatement(found, statement, { source, docs });
  }
  return found;
}

function readStatement(found, statement, text) {
  if (statement.type === 'ImportDeclaration') readImport(found, statement);
  else if (statement.type === 'ExportAllDeclaration') found.stars.push(statement.source.value);
  else readDeclaration(found, statement, text);
}

function readDeclaration(found, statement, text) {
  const exported = statement.type === 'ExportNamedDeclaration';
  if (exported) readExportSpecifiers(found, statement);
  const declaration = exported ? statement.declaration : statement;
  if (!hasDeclaration(declaration)) return;
  const part = {
    doc: docBefore(statement.start, text),
    code: cleanDeclaration(text.source.slice(statement.start, statement.end)),
  };
  addDeclarations(found, { names: namesOf(declaration), type: declaration.type, part, exported });
}

function readImport(found, statement) {
  for (const specifier of statement.specifiers) {
    found.imports.set(specifier.local.name, {
      source: statement.source.value,
      name: specifier.imported?.name ?? 'default',
    });
  }
}

function readExportSpecifiers(found, statement) {
  for (const specifier of statement.specifiers) {
    found.exports.set(specifier.exported.name, {
      source: statement.source?.value ?? null,
      name: specifier.local.name,
    });
  }
}

/** An export statement with a list of names has no declaration. */
function hasDeclaration(declaration) {
  return declaration !== null && DECLARATION_TYPES.has(declaration.type);
}

/** A function with overloads has one part for each overload. */
function addDeclarations(found, { names, type, part, exported }) {
  for (const name of names) {
    const entry = found.declarations.get(name) ?? { name, type, parts: [] };
    entry.parts.push(part);
    found.declarations.set(name, entry);
    if (exported) found.exports.set(name, { source: null, name });
  }
}

function namesOf(declaration) {
  if (declaration.type === 'VariableDeclaration') {
    return declaration.declarations.map((declarator) => declarator.id.name);
  }
  return [declaration.id.name];
}

/** The TSDoc comment that ends directly before `start`, without the comment marks. */
function docBefore(start, text) {
  const comment = text.docs.find(
    (candidate) => candidate.end <= start && text.source.slice(candidate.end, start).trim() === '',
  );
  if (comment === undefined) return '';
  return comment.value
    .slice(1)
    .split('\n')
    .map((line) => line.replace(/^\s*\* ?/, ''))
    .join('\n')
    .trim();
}

const INTERNAL_MEMBER =
  /[ \t]*\/\*\*(?:(?!\*\/)[\s\S])*@internal(?:(?!\*\/)[\s\S])*\*\/\s*[^;]*;\n?/g;
const PRIVATE_MEMBER = /^[ \t]*(?:#private|private [^;]*);\n/gm;

/** The declaration as a caller writes it: no `export declare`, no private or internal member. */
function cleanDeclaration(code) {
  return code
    .replace(/^export /, '')
    .replace(/^declare /, '')
    .replace(INTERNAL_MEMBER, '')
    .replace(PRIVATE_MEMBER, '');
}

function resolveFile(fromFile, specifier) {
  return path.resolve(path.dirname(fromFile), specifier.replace(/\.js$/, '.d.ts'));
}

/** The declaration that `name` of `file` refers to, through re-exports and imports. */
function resolve(file, name, seen = new Set()) {
  const key = `${file}#${name}`;
  if (seen.has(key)) return null;
  seen.add(key);
  const found = loadModule(file);
  const link = linkOf(found, name);
  if (link === undefined) return resolveStar(found, name, seen);
  if (link.source !== null) return resolve(resolveFile(file, link.source), link.name, seen);
  return resolveLocal(found, link.name, seen);
}

/** Where the file gets `name` from: an export statement, or an import. */
function linkOf(found, name) {
  return found.exports.get(name) ?? found.imports.get(name);
}

/** A declaration in the file, or a name that the file imports and then exports. */
function resolveLocal(found, name, seen) {
  const local = found.declarations.get(name);
  if (local !== undefined) return local;
  const imported = found.imports.get(name);
  if (imported === undefined) return null;
  return resolve(resolveFile(found.file, imported.source), imported.name, seen);
}

function resolveStar(found, name, seen) {
  for (const source of found.stars) {
    const declaration = resolve(resolveFile(found.file, source), name, seen);
    if (declaration !== null) return declaration;
  }
  return null;
}

function exportedNames(file, seen = new Set()) {
  if (seen.has(file)) return [];
  seen.add(file);
  const found = loadModule(file);
  const names = [...found.exports.keys()];
  for (const source of found.stars) {
    names.push(...exportedNames(resolveFile(file, source), seen));
  }
  return [...new Set(names)];
}

/** A TSDoc comment as Markdown: the text, then one list item for each tag. */
function renderDoc(doc) {
  if (doc === '') return '';
  const lines = doc.split('\n');
  const firstTag = lines.findIndex((line) => line.startsWith('@'));
  const text = (firstTag === -1 ? lines : lines.slice(0, firstTag)).join('\n').trim();
  const tags = firstTag === -1 ? [] : joinTagLines(lines.slice(firstTag));
  const items = tags.map(renderTag).filter((item) => item !== '');
  return [text, items.join('\n')].filter((part) => part !== '').join('\n\n');
}

function joinTagLines(lines) {
  const tags = [];
  for (const line of lines) {
    if (line.startsWith('@')) tags.push(line);
    else tags[tags.length - 1] += ` ${line.trim()}`;
  }
  return tags;
}

function renderTag(tag) {
  const param = /^@param\s+(\S+)\s+(.*)$/.exec(tag);
  if (param !== null) return `- \`${param[1]}\`: ${param[2]}`;
  const thrown = /^@throws\s+\{([^}]+)\}\s+(.*)$/.exec(tag);
  if (thrown !== null) return `- Throws \`${thrown[1]}\`: ${thrown[2]}`;
  const returned = /^@returns?\s+(.*)$/.exec(tag);
  if (returned !== null) return `- Returns ${returned[1]}`;
  return '';
}

function renderDeclaration(declaration) {
  const docs = declaration.parts.map((part) => renderDoc(part.doc)).filter((doc) => doc !== '');
  const code = declaration.parts.map((part) => part.code).join('\n');
  return [`### \`${declaration.name}\``, ...new Set(docs), `\`\`\`ts\n${code}\n\`\`\``].join(
    '\n\n',
  );
}

function renderPage(entry) {
  const declarations = exportedNames(entry.file)
    .map((name) => {
      const declaration = resolve(entry.file, name);
      if (declaration === null) throw new Error(`${entry.specifier}: no declaration for ${name}`);
      return { ...declaration, name };
    })
    .sort((left, right) => left.name.localeCompare(right.name, 'en'));
  const parts = [
    `# \`${entry.specifier}\``,
    '<!-- Generated by scripts/docs/generate-api-docs.mjs. Do not edit. Run `npm run docs:api`. -->',
    `\`\`\`js\nimport { ... } from '${entry.specifier}';\n\`\`\``,
  ];
  for (const section of SECTIONS) {
    const members = declarations.filter((declaration) => section.types.includes(declaration.type));
    if (members.length === 0) continue;
    parts.push(`## ${section.title}`, ...members.map(renderDeclaration));
  }
  return { markdown: `${parts.join('\n\n')}\n`, names: declarations.map((item) => item.name) };
}

function pageName(specifier) {
  return `${specifier.replaceAll('/', '-')}.md`;
}

fs.rmSync(outDir, { recursive: true, force: true });
fs.mkdirSync(outDir, { recursive: true });

const index = [
  '# API reference',
  '<!-- Generated by scripts/docs/generate-api-docs.mjs. Do not edit. Run `npm run docs:api`. -->',
  'One page for each entry point of the package. Each page lists the exported names with their declarations.',
  '| Import | Exported names |\n| --- | --- |',
];
const rows = [];
for (const entry of entryPoints()) {
  const page = renderPage(entry);
  fs.writeFileSync(path.join(outDir, pageName(entry.specifier)), page.markdown);
  const names = page.names.map((name) => `\`${name}\``).join(', ');
  rows.push(`| [\`${entry.specifier}\`](./${pageName(entry.specifier)}) | ${names} |`);
}
index[index.length - 1] += `\n${rows.join('\n')}`;
fs.writeFileSync(path.join(outDir, 'README.md'), `${index.join('\n\n')}\n`);

console.log(`Generated the API reference for ${rows.length} entry points in ${outDir}`);
