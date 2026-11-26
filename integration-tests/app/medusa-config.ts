// Fixture Medusa app for the plugin's integration suite: loads the BUILT plugin by its package name
// (integration-tests/node_modules/@navexa/agecheck-medusa is a symlink to the repo, made by the
// suite's global setup) against the mock AgeCheck engine the suite starts.
import { defineConfig } from "@medusajs/framework/utils"

const mockUrl = process.env.AGECHECK_MOCK_URL || "http://127.0.0.1:55913"

module.exports = defineConfig({
  projectConfig: {
    databaseUrl: process.env.DATABASE_URL,
    http: {
      jwtSecret: "agecheck-fixture-jwt",
      cookieSecret: "agecheck-fixture-cookie",
      storeCors: "http://localhost:8888",
      adminCors: "http://localhost:9000",
      authCors: "http://localhost:9000",
    },
  },
  admin: { disable: true },
  plugins: [
    {
      resolve: "@navexa/agecheck-medusa",
      options: {
        apiUrl: mockUrl,
        // The mock's fixture keys (tests/mock-agecheck/keys.json): live start and fulfilment keys.
        startApiKey: "txk_1111111111111111111111111111111111111111111111111111111111111111",
        fulfillmentApiKey: "txk_2222222222222222222222222222222222222222222222222222222222222222",
        webhookSecret: "fixture-webhook-secret",
        mode: process.env.AGECHECK_FIXTURE_MODE || "pre-payment",
        // http on localhost is allowed; the origin is one of the mock's allowed origins.
        returnUrl: "http://localhost:8888/checkout",
        exemptSalesChannelIds: process.env.AGECHECK_EXEMPT_CHANNEL ? [process.env.AGECHECK_EXEMPT_CHANNEL] : [],
        timeoutMs: 3000,
      },
    },
  ],
})
