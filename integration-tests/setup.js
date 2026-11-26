// Integration suite setup: the fixture app's Postgres (DB_* env, defaults for a local container) and
// the in-process modules Medusa's test runner needs. The suite starts its own mock AgeCheck engine.
process.env.DB_HOST = process.env.DB_HOST || "127.0.0.1"
process.env.DB_USERNAME = process.env.DB_USERNAME || "postgres"
process.env.DB_PASSWORD = process.env.DB_PASSWORD || "postgres"
process.env.DB_PORT = process.env.DB_PORT || "5432"
process.env.NODE_ENV = process.env.NODE_ENV || "test"
