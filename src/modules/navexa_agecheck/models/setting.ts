import { model } from "@medusajs/framework/utils"

/**
 * Plugin-wide values: installed_at (orders created before it are left alone), last_webhook_at
 * (shown on the admin status page) and the store-wide link block.
 */
const Setting = model.define("navexa_agecheck_setting", {
  id: model.id({ prefix: "acst" }).primaryKey(),
  key: model.text().unique("IDX_navexa_agecheck_setting_key"),
  value: model.text(),
})

export default Setting
