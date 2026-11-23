/**
 * Backward-compatible entry point for the deploy-time model lock.
 *
 * The implementation lives in `Models.ts`; re-exporting it keeps the root
 * barrel's `Models` the same object as the `/Models` subpath's.
 */
export { Models, validate, type ModelLockOptions } from "./Models.ts";
