import { DbError, errorCodeName } from "./errors.ts";

/** Errors in the connections between servers and clients, with the names of classes that Proton has for them. */

/** An error that came from the other side. */
export interface RemoteError {
	readonly code: number;
	/** As it is shown, with the class in front. */
	readonly text: string;
}

/** `Code: 62. DB::Exception: … (SYNTAX_ERROR)` */
export function errorDisplay({ code, text }: RemoteError): string {
	return `Code: ${code}. ${text}${text.endsWith(".") ? "" : "."} (${errorCodeName(code) ?? ""})`;
}

/** An error that the other side has sent, thrown here. */
export class RemoteFailure extends DbError {
	/** `DB::Exception: `, if the other side has named it. */
	readonly #className: string;

	constructor({ code, text }: RemoteError) {
		const className = /^DB::\w+: /.exec(text)?.[0] ?? "";
		super(code, text.slice(className.length));
		this.#className = className;
	}

	override copy(): RemoteFailure {
		return new RemoteFailure({ code: this.code, text: this.#className + this.message });
	}

	override display(): string {
		return errorDisplay({ code: this.code, text: this.#className + this.message });
	}
}

/** Something wrong with the connection itself. */
export class NetError extends DbError {
	override copy(): NetError {
		return new NetError(this.codeName, this.message);
	}

	override display(): string {
		return super.display().replace("DB::Exception", "DB::NetException");
	}
}
