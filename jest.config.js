module.exports = {
  preset: 'ts-jest',
  globals: { 'ts-jest': { isolatedModules: true } },
  testEnvironment: 'node',
  testMatch: ['**/__tests__/**/*.test.ts'],
  setupFilesAfterEnv: ['<rootDir>/__tests__/helpers/setup.ts'],
  // Tests run in a random order, so one that depends on another fails. Jest prints the seed;
  // repeat an order with `npm test -- --seed=<seed>`.
  randomize: true,
  collectCoverageFrom: ['src/**/*.ts'],
  // Floor set on 2026-12-19 from measured baseline (lines: 85.24%, branches: 70.30%).
  // Raise deliberately when coverage improves; never lower without explanation.
  coverageThreshold: {
    global: {
      lines: 83,
      branches: 68,
    },
  },
};
