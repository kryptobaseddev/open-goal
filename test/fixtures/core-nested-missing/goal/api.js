// T242 fixture: an installed core whose nested dependency is missing. Importing
// it fails with ERR_MODULE_NOT_FOUND for that dependency, which must read as a
// load-error (core is installed but broken), never as not-installed.
export * from "@cleocode/t242-fixture-dependency-not-installed"
export const GOAL_API_VERSION = 1
