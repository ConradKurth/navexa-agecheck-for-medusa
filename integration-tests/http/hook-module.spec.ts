// A host with NO validate hook of its own registers the plugin's check with one import
// (`import "@navexa/agecheck-medusa/hooks/complete-cart"`): completion is refused without a pass and
// admitted after one.
process.env.AGECHECK_FIXTURE_MODE = "pre-payment"

import path from "path"
import { medusaIntegrationTestRunner } from "@medusajs/test-utils"
import { complete, decideOnHostedPage, mockPost, readyCart, refreshCheck, seedStore, startCheck, startMock, stopMock, type Store } from "../helpers/agecheck"

jest.setTimeout(120 * 1000)

beforeAll(startMock)
afterAll(stopMock)

medusaIntegrationTestRunner({
  cwd: path.join(__dirname, "../app-hook-module"),
  testSuite: ({ api, getContainer }) => {
    let store: Store

    beforeAll(async () => {
      store = await seedStore(getContainer())
    })

    beforeEach(async () => {
      await mockPost("/__mock/reset")
    })

    it("refuses without a pass and completes after one", async () => {
      const { cartId, headers } = await readyCart(api, store)
      const refused = await complete(api, cartId, headers)
      expect(refused.status).toBe(400)
      expect(refused.data.message).toMatch(/not been age-verified/)
      expect((globalThis as { __hostValidateRuns?: number }).__hostValidateRuns).toBeUndefined()

      const start = await startCheck(api, cartId, headers)
      await decideOnHostedPage(start.hosted_url, "pass")
      expect((await refreshCheck(api, cartId, headers)).status).toBe("passed")
      const done = await complete(api, cartId, headers)
      expect(done.status).toBe(200)
      expect(done.data.type).toBe("order")
    })
  },
})
