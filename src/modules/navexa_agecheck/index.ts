import { Module } from "@medusajs/framework/utils"
import { NAVEXA_AGECHECK_MODULE } from "../../lib/deps"
import validateOptionsLoader from "./loaders/validate-options"
import NavexaAgeCheckModuleService from "./service"

export { NAVEXA_AGECHECK_MODULE }

export default Module(NAVEXA_AGECHECK_MODULE, {
  service: NavexaAgeCheckModuleService,
  loaders: [validateOptionsLoader],
})
