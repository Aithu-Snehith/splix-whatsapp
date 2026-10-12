/**
 * Imported FIRST by handler.test.ts: ESM evaluates imports in order, so these
 * are set before config.ts / parser.ts read them. The agent path is on and
 * "AI available" is true, but the handler's adapter is swapped for a scripted
 * mock — nothing ever reaches the network (the dummy key would fail anyway).
 */
delete process.env.SPLIX_DEBUG; // .env on this box sets it; keep test output clean
process.env.SPLIX_PROVIDER = "anthropic";
process.env.ANTHROPIC_API_KEY = "test-dummy-key-never-used";
process.env.SPLIX_AGENT = "1";
delete process.env.SPLIX_AUTO_CAPTURE;
