// Vitest setup file (vitest.config.ts): after each test file, remove the
// temp folders tempDir() made in it.

import { afterAll } from "vitest";
import { removeTempDirs } from "./temp.ts";

afterAll(removeTempDirs);
