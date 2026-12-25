/**
 * Renews the answers for the unit tests of the functions of arrays, tuples and maps; run it after changing the expressions:
 * `PROTON_URL=http://localhost:3218 node conformance/functions-arrays-answers.ts` (the port that writes names of types as Proton does).
 */
import { writeAnswers } from "./answers.ts";
import { expressions } from "./functions-arrays-expressions.ts";

await writeAnswers("functions-arrays", expressions);
