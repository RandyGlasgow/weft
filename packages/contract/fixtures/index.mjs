/**
 * Fixture loader. Plain JSON on disk so the Go runner reads the same bytes —
 * `packages/go/contract_test.go` parses these files directly rather than
 * receiving a translated copy.
 */
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";

const HERE = dirname(fileURLToPath(import.meta.url));

const load = async (name) => JSON.parse(await readFile(resolve(HERE, name), "utf8"));

export const spanFixtures = () => load("spans.json");
export const ruleFixtures = () => load("rules.json");
export const contract = () => load("../contract.json");
