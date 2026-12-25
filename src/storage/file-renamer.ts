import { DbError } from "../common/errors.ts";

/** Checks a rule for new names of files, as the setting `rename_files_after_processing` has it. */
export function checkRenamingRule(rule: string): void {
	const invalid = (problem: string): never => {
		throw new DbError("BAD_ARGUMENTS", `Invalid renaming rule: ${problem}`);
	};
	if (!/^([^%]|%[fet%])*$/s.test(rule)) invalid("Allowed placeholders only %f, %e, %t, and %%");
	const signs = rule.replace(/%[fet]/g, "").split("%").length - 1;
	if (signs % 2) invalid("Odd number of consecutive percentage signs");
}

/** Makes the new name of a file: `%f` is the old one without the ending, `%e` the ending with its dot, and `%t` the time in microseconds. */
export function renamed(name: string, rule: string): string {
	const dot = name.lastIndexOf(".");
	const [base, extension] = dot > 0 ? [name.slice(0, dot), name.slice(dot)] : [name, ""];
	return rule
		.replaceAll("%%", "%")
		.replaceAll("%e", () => extension)
		.replaceAll("%f", () => base)
		.replaceAll("%t", () => String(Date.now() * 1000));
}
