/**
 * Renews the answers for the unit tests of the JSON functions; run it after changing the expressions:
 * `PROTON_URL=http://localhost:3218 node conformance/functions-json-answers.ts` (the port that writes names of types as Proton does).
 */
import { writeAnswers } from "./answers.ts";
import { expressions } from "./functions-json-expressions.ts";

await writeAnswers("functions-json", expressions);
