// Loads the Rust addon. Types are generated from crates/striptease-napi (src/shared/native.d.ts).
import { join } from 'node:path';

import type * as NativeModule from '../shared/native';

export type Native = typeof NativeModule;

// eslint-disable-next-line @typescript-eslint/no-require-imports
export const native: Native = require(join(__dirname, '..', 'native', 'striptease.node'));
