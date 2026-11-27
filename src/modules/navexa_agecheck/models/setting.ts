import { model } from "@medusajs/framework/utils"

/**
 * Plugin-wide values: installed_at (orders created before it are left alone), last_webhook_at
 * (shown on the admin status page), the store-wide link block, the release sweep's untracked-order
 * cursor and its untracked_alerted:<order id> rows (one per alerted order), one
 * placed_while_off:order:<id> or placed_while_off:cart:<id> row per order placed while mode was
 * "off", and one on_seen:cart:<id> row per cart a process with checks on checked at completion
 * (lib/off-marks.ts; deleted 30 days after its updated_at, the cart's last sighting, together with
 * the cart's off mark).
 */
const Setting = model.define("navexa_agecheck_setting", {
  id: model.id({ prefix: "acst" }).primaryKey(),
  key: model.text().unique("IDX_navexa_agecheck_setting_key"),
  value: model.text(),
})

export default Setting
