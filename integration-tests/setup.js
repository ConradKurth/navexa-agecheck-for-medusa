// Integration suite env: the fixture app's Postgres (DB_* env; defaults for a local container) and
// where the suite's mock AgeCheck engine listens. "localhost", not 127.0.0.1: Medusa's test runner
// turns SSL on for any database URL without "localhost" in it.
process.env.DB_HOST = process.env.DB_HOST || "localhost"
process.env.DB_USERNAME = process.env.DB_USERNAME || "postgres"
process.env.DB_PASSWORD = process.env.DB_PASSWORD || "postgres"
process.env.DB_PORT = process.env.DB_PORT || "5432"
process.env.AGECHECK_MOCK_PORT = process.env.AGECHECK_MOCK_PORT || "55913"
process.env.AGECHECK_MOCK_URL = `http://127.0.0.1:${process.env.AGECHECK_MOCK_PORT}`
