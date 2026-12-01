/**
 * The vendored PINT AE schematron release (server/assets/einvoice/schematron/<version>/).
 * Single source of truth: validate.ts, scripts/validate-ubl.mjs and the tests derive
 * the artefact folder from this constant. Dependency-free so a script can load it.
 */
export const PINT_AE_SCHEMATRON_VERSION = "2026.11";
