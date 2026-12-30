// The only DSH plugin entry. All functionality is composed by the core runtime.
import { createGuardRuntime } from './guard-runtime.js';
export { Config } from './guard-config.js';
export const name='loop-guard';
export const inject=[];
export function apply(ctx,config) { createGuardRuntime(ctx,config).start(); }
