/**
 * The generic organizing rules returned with every scan. Nothing here may
 * mention a concrete user, host, or product: those belong in
 * `organize.instructions`, which is appended verbatim.
 * @module dsh-memory-lite/src/organize/rules
 */
import type { OrganizeConfig } from '../config.js';
export declare function organizeRules(config: OrganizeConfig): string;
