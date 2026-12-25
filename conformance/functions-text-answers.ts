/**
 * Renews the answers for the unit tests of the text functions; run it after changing the expressions:
 * `PROTON_URL=http://localhost:3218 node conformance/functions-text-answers.ts` (the port that writes names of types as Proton does).
 */
import { writeAnswers } from "./answers.ts";
import { expressions } from "./functions-text-expressions.ts";

await writeAnswers("functions-text", expressions);
