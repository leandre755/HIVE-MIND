import { describe, expect, it } from '@jest/globals';
import { join } from 'node:path';
import { safeReaddirSync, safeReadFileSync, safeStatSync } from '../../../utils/safeFs.js';

const SOURCES = join(process.cwd(), 'src');

function listSourceFiles(directory: string): string[] {
  return safeReaddirSync(directory).flatMap((name) => {
    const path = join(directory, name);
    if (safeStatSync(path).isDirectory()) return name === 'tests' ? [] : listSourceFiles(path);
    return /\.[jt]s$/.test(name) ? [path] : [];
  });
}

const listNames = (text: string, pattern: RegExp): string[] =>
  [...text.matchAll(pattern)].map(([, name]) => name);

describe('supabase_setup.sql', () => {
  const setup = safeReadFileSync(join(SOURCES, 'supabase', 'supabase_setup.sql'));
  const created = listNames(setup, /CREATE (?:TABLE IF NOT EXISTS|VIEW) public\.(\w+)/g);

  it('creates every table the code uses', () => {
    const used = listSourceFiles(SOURCES).flatMap((path) =>
      listNames(safeReadFileSync(path), /(?<!Buffer)\.from\(\s*['"](\w+)['"]/g),
    );
    expect(new Set(used).size).toBeGreaterThan(20);
    expect([...new Set(used)].filter((table) => !created.includes(table))).toEqual([]);
  });

  it('never gives real memories to the nightly cleanup, which deletes them', () => {
    expect(setup).toContain('CREATE TABLE IF NOT EXISTS public.semantic_memory');
    expect(setup).not.toMatch(/VIEW public\.semantic_memory/);
  });
});
