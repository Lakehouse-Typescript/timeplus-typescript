import type { DbError } from "../../common/errors.ts";
import { libraryError } from "../arrow/errors.ts";

/** An error that Proton gets from the library for Avro. */
export const avroError = (text: string): DbError => libraryError("avro::Exception", text);
