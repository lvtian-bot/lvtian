#!/usr/bin/env node
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

const distDir = fileURLToPath(new URL('../dist', import.meta.url));
fs.rmSync(distDir, { recursive: true, force: true });
