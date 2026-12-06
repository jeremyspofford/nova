import { GrepIndex } from "@nova/core/memory/grep-index";
import { memoryIndexContract } from "./suite.ts";

memoryIndexContract("grep (core/memory)", () => new GrepIndex());
