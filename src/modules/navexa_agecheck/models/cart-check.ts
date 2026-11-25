import { model } from "@medusajs/framework/utils"

/**
 * One pre-payment age check per (cart, ship-to): the trusted cart state the validate hook reads
 * instead of shopper-editable cart metadata. Holds ids, statuses and a keyed hash of the ship-to
 * only; no PII. Rows older than 30 days are deleted by the release sweep.
 */
const CartCheck = model
  .define("navexa_agecheck_cart_check", {
    id: model.id({ prefix: "accc" }).primaryKey(),
    cart_id: model.text().index("IDX_navexa_agecheck_cart_check_cart_id"),
    /** shipToHash(cart_id, ship-to): SHA-256 of the engine's canonical ship-to form. */
    ship_to_hash: model.text(),
    verification_id: model.text().nullable(),
    status: model.enum(["none", "pending", "passed", "failed"]).default("none"),
    pass_class: model.text().nullable(),
    livemode: model.boolean().nullable(),
    /** CreateVerification idempotency counter: a new verification for the same cart and ship-to takes the next one. */
    start_count: model.number().default(0),
    passed_at: model.dateTime().nullable(),
  })
  .indexes([
    {
      name: "IDX_navexa_agecheck_cart_check_cart_ship_to",
      on: ["cart_id", "ship_to_hash"],
      unique: true,
      where: "deleted_at IS NULL",
    },
  ])

export default CartCheck
