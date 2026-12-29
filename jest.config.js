// `telegram` charge `domutils` 4 (ESM seul) par `require()`. Node le permet dès 22.12,
// mais Jest seulement à partir de Node 24.9 : en dessous, il faut convertir le paquet.
const DOMUTILS_FILES = '/node_modules/domutils/.+\\.js$';
// Jest adapte les séparateurs Windows dans `transformIgnorePatterns`, pas dans `transform`.
const DOMUTILS_TRANSFORM_KEY = DOMUTILS_FILES.replaceAll('/', '[/\\\\]');

/** @type {import('ts-jest').JestConfigWithTsJest} */
const jestConfig = {
  // Use the ESM preset for ts-jest
  preset: 'ts-jest/presets/default-esm',
  testEnvironment: 'node',
  maxWorkers: 2,
  setupFiles: ['<rootDir>/src/tests/isolateWorkspace.ts'],
  moduleNameMapper: {
    '^(\\.{1,2}/.*)\\.js$': '$1',
  },
  transform: {
    // Configure ts-jest to use ESM
    '^.+\\.tsx?$': [
      'ts-jest',
      {
        useESM: true,
        tsconfig: 'tsconfig.test.json',
        // Disable ts-jest diagnostics because they produce false positives (TS1378, TS1343)
        // in our ESM test environment. Real type safety is enforced by `tsc --noEmit`.
        diagnostics: false,
        isolatedModules: true,
      },
    ],
    [DOMUTILS_TRANSFORM_KEY]: [
      'ts-jest',
      {
        useESM: true,
        tsconfig: { allowJs: true, module: 'esnext', target: 'es2022' },
        diagnostics: false,
        isolatedModules: true,
      },
    ],
  },
  transformIgnorePatterns: [`^(?!.*${DOMUTILS_FILES}).*/node_modules/`],
  extensionsToTreatAsEsm: ['.ts', '.tsx'],
  testMatch: ['**/tests/**/*.test.ts'],
  testPathIgnorePatterns: ['/node_modules/', '<rootDir>/\\.claude/worktrees/'],
};

export default jestConfig;
