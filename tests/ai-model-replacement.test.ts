/**
 * THE MODELS WE CALL ARE ONES OPENAI STILL SERVES.
 * Run: bun tests/ai-model-replacement.test.ts
 *
 * OpenAI shut down gpt-5-nano and gpt-5-mini on 2026-12-11 and every AI call
 * failed. Their replacements also dropped reasoning effort "minimal". The app,
 * the briefing function and the database allowlist have to move together.
 */
import { PGlite } from "@electric-sql/pglite";
import { AI_CHAIN, SUPABASE_STUBS, readRepo } from "./_support/ai-db";
import { AI_MODELS, AI_REASONING_EFFORT, modelForTier } from "../src/lib/ai/models";
import { MODEL_PRICES_MICROS_PER_1M } from "../src/lib/ai-pricing";

let pass = 0,
  fail = 0;
function t(name: string, cond: boolean, extra: unknown = "") {
  if (cond) {
    pass++;
    console.log(`  PASS  ${name}`);
  } else {
    fail++;
    console.log(`  FAIL  ${name}  ${JSON.stringify(extra)}`);
  }
}

const RETIRED = ["gpt-5-nano", "gpt-5-mini"];
/** The efforts the model pages of both replacements list. */
const EFFORTS = ["none", "low", "medium", "high", "xhigh", "max"];

console.log("\n=== the app ===");
t("standard is OpenAI's replacement for gpt-5-nano", modelForTier("standard") === "gpt-6-luna");
t("premium is OpenAI's replacement for gpt-5-mini", modelForTier("premium") === "gpt-6.1-terra");
t("no retired model is on the allowlist", !AI_MODELS.some((m) => RETIRED.includes(m)), AI_MODELS);
t("the reasoning effort is one both models accept", EFFORTS.includes(AI_REASONING_EFFORT));
for (const m of AI_MODELS) {
  const p = MODEL_PRICES_MICROS_PER_1M[m];
  t(`${m} has its own price`, !!p && p.input > p.cachedInput && p.output > p.input, p);
}
const edge = readRepo("supabase/functions/_shared/openai.ts");
t(
  "the briefing function sends the same model and effort",
  edge.includes(`BRIEFING_MODEL = "${modelForTier("standard")}"`) &&
    edge.includes(`reasoning: { effort: "${AI_REASONING_EFFORT}" }`),
);

console.log("\n=== the database ===");
const allowlistOf = async (db: PGlite) => {
  const { rows } = await db.query<{ src: string; def: string }>(
    `SELECT (SELECT prosrc FROM pg_proc WHERE proname = 'ai_reserve') AS src,
            (SELECT pg_get_constraintdef(oid) FROM pg_constraint WHERE conname = 'ai_spend_model_check') AS def`,
  );
  return {
    reserve: rows[0]!.src.match(/_model NOT IN \(([^)]*)\)/)?.[1] ?? "",
    check: rows[0]!.def,
  };
};
const db = await PGlite.create();
await db.exec(SUPABASE_STUBS);
for (const file of AI_CHAIN) await db.exec(readRepo(file));
const now = await allowlistOf(db);
t(
  "ai_reserve accepts every model the app uses",
  AI_MODELS.every((m) => now.reserve.includes(`'${m}'`)),
  now,
);
t("ai_reserve refuses the retired ones", !RETIRED.some((m) => now.reserve.includes(`'${m}'`)), now);
t(
  "the table keeps past rows valid beside the new models",
  [...AI_MODELS, ...RETIRED].every((m) => now.check.includes(`'${m}'`)),
  now,
);

const NAME = "20261231000100_ai_model_replacement";
const again = (await db.exec(readRepo(`supabase/migrations/${NAME}.sql`))).at(-1)!.rows as Array<{
  ok: boolean;
}>;
t(
  "the migration is safe to run twice, every verification row true",
  again.length > 0 && again.every((r) => r.ok),
  again,
);
await db.exec(readRepo(`supabase/rollback/${NAME}_rollback.sql`));
const back = await allowlistOf(db);
t(
  "its rollback restores the previous allowlist",
  RETIRED.every((m) => back.reserve.includes(`'${m}'`)),
  back,
);

console.log(`\n${pass} passed, ${fail} failed`);
if (fail > 0) process.exit(1);
