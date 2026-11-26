import { defineMiddlewares } from "@medusajs/framework/http"
import { adminDraftOrderGuard, adminOrderUpdateGuard, draftConvertOffMark, fulfilmentGuard, storeCartGuard, workflowRunGuard } from "../lib/guards"

// Plugin middleware composes with core and host middleware (Medusa scans every source dir and
// concatenates their middlewares), and a matcher with methods is an exact Express route, so each
// guard runs only on the path it names.
export default defineMiddlewares({
  routes: [
    // Shoppers never write agecheck_* cart keys, nor move a cart between sales channels while exempt
    // channels exist.
    { matcher: "/store/carts", methods: ["POST"], middlewares: [storeCartGuard] },
    { matcher: "/store/carts/:id", methods: ["POST"], middlewares: [storeCartGuard] },

    // A held order's ship-to is locked and its agecheck_* keys are the plugin's alone.
    { matcher: "/admin/orders/:id", methods: ["POST"], middlewares: [adminOrderUpdateGuard] },
    // A draft's metadata becomes the order's on convert-to-order, so drafts never carry agecheck_* keys.
    { matcher: "/admin/draft-orders", methods: ["POST"], middlewares: [adminDraftOrderGuard] },
    { matcher: "/admin/draft-orders/:id", methods: ["POST"], middlewares: [adminDraftOrderGuard] },
    // With mode "off", a converted draft is marked as placed while off (lib/off-marks.ts).
    { matcher: "/admin/draft-orders/:id/convert-to-order", methods: ["POST"], middlewares: [draftConvertOffMark] },

    // The fulfilment block: 409 agecheck_held unless the order is exempt or cleared.
    { matcher: "/admin/orders/:id/fulfillments", methods: ["POST"], middlewares: [fulfilmentGuard] },
    { matcher: "/admin/orders/:id/fulfillments/:fulfillment_id/shipments", methods: ["POST"], middlewares: [fulfilmentGuard] },
    { matcher: "/admin/orders/:id/fulfillments/:fulfillment_id/mark-as-delivered", methods: ["POST"], middlewares: [fulfilmentGuard] },
    { matcher: "/admin/fulfillments", methods: ["POST"], middlewares: [fulfilmentGuard] },
    { matcher: "/admin/fulfillments/:id/shipment", methods: ["POST"], middlewares: [fulfilmentGuard] },
    // Only with the holdCapture option (the guard checks it).
    { matcher: "/admin/payments/:id/capture", methods: ["POST"], middlewares: [fulfilmentGuard] },
    // The generic workflow runner would run those workflows past every guard above.
    { matcher: "/admin/workflows-executions/:workflow_id/run", methods: ["POST"], middlewares: [workflowRunGuard] },

    // The webhook's signature is over the exact raw bytes.
    { matcher: "/webhooks/agecheck", methods: ["POST"], bodyParser: { preserveRawBody: true } },
  ],
})
