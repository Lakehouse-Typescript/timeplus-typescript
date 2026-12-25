/**
 * Renews the answers for the unit tests of the misc functions; run it after changing the expressions:
 * `PROTON_URL=http://localhost:3218 node conformance/functions-misc-answers.ts` (the port that writes names of types as Proton does).
 */
import { writeAnswers } from "./answers.ts";
import { expressions } from "./functions-misc-expressions.ts";

await writeAnswers("functions-misc", expressions);
