/** The files of the site list in `test/fixtures/site-list/`. */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import type { Site, SiteResults } from './site-list.js';
import type { Recording } from './site-recording.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
/** This file runs from `tools/` in a test, and from `build/tools/` as a compiled tool. */
export const REPO_ROOT = path.resolve(
  HERE,
  path.basename(path.dirname(HERE)) === 'build' ? '../..' : '..',
);
const LIST_DIR = path.join(REPO_ROOT, 'test/fixtures/site-list');
const EXPECTED_PATH = path.join(LIST_DIR, 'expected.json');
export const RECORDING_DIR = path.join(LIST_DIR, 'recordings');

const readJson = (file: string): unknown => JSON.parse(fs.readFileSync(file, 'utf8'));

export const writeJson = (file: string, value: unknown): void => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);
};

export const readSites = (): readonly Site[] =>
  readJson(path.join(LIST_DIR, 'sites.json')) as Site[];

/** The saved result of each site: the result of a scan of its recorded responses. */
export const readExpected = (): SiteResults => readJson(EXPECTED_PATH) as SiteResults;

export const writeExpected = (results: SiteResults): void => {
  writeJson(EXPECTED_PATH, results);
};

const recordingPath = (name: string): string => path.join(RECORDING_DIR, `${name}.json`);

export const readRecording = (name: string): Recording =>
  readJson(recordingPath(name)) as Recording;

export const writeRecording = (name: string, recording: Recording): void => {
  writeJson(recordingPath(name), recording);
};

/** The sites to work on: the full list, or the one site that `--only=<name>` names. */
export const selectSites = (argv: readonly string[]): readonly Site[] => {
  const sites = readSites();
  const only = argv.find((arg) => arg.startsWith('--only='))?.slice('--only='.length);
  if (only === undefined) return sites;
  const selected = sites.filter((site) => site.name === only);
  if (selected.length === 0) throw new Error(`no site with the name "${only}" in the site list`);
  return selected;
};
