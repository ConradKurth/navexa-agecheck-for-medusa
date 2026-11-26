// Two projects: unit specs (src/**/__tests__/*.unit.spec.ts) run without a database; the integration
// suite (integration-tests/http/*.spec.ts) boots the fixture Medusa app against Postgres and the
// mock AgeCheck engine, and needs `npm run build` first (the fixture loads the built plugin).
const transform = {
  "^.+\\.[jt]sx?$": [
    "@swc/jest",
    {
      jsc: {
        parser: { syntax: "typescript", tsx: true, decorators: true },
        target: "es2021",
      },
    },
  ],
}

module.exports = {
  projects: [
    {
      displayName: "unit",
      testEnvironment: "node",
      transform,
      moduleFileExtensions: ["js", "ts", "tsx", "json"],
      testMatch: ["<rootDir>/src/**/__tests__/**/*.unit.spec.[jt]s?(x)"],
      modulePathIgnorePatterns: ["<rootDir>/.medusa/", "<rootDir>/integration-tests/app/.medusa/"],
    },
    {
      displayName: "integration",
      testEnvironment: "node",
      transform,
      moduleFileExtensions: ["js", "ts", "json"],
      testMatch: ["<rootDir>/integration-tests/http/**/*.spec.[jt]s"],
      // The fixture apps load the built plugin from .medusa/server, so it must stay resolvable here.
      modulePathIgnorePatterns: ["<rootDir>/integration-tests/app/.medusa/", "<rootDir>/integration-tests/app-hook-module/.medusa/"],
      setupFiles: ["<rootDir>/integration-tests/setup.js"],
      globalSetup: "<rootDir>/integration-tests/global-setup.js",
    },
  ],
}
