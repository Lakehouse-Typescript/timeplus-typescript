import type { ByteString } from "../../../common/bstr.ts";
import { DbError } from "../../../common/errors.ts";
import { randomUuid } from "../../../common/uuid.ts";
import type { AwsCredentials } from "../../../connectors/s3/signature.ts";
import { remembered } from "../../../connectors/s3/credentials.ts";
import type { QueryContext } from "../../../interpreter/context.ts";
import type { AlterCommand } from "../../../parser/ast.ts";
import type { PlanStep } from "../../../processors/plan.ts";
import { changeFormatSettings, type FormatSettings } from "../../../serialization/index.ts";
import type { Database } from "../../catalog.ts";
import { FormatReading } from "../../formatted-rows.ts";
import { isCommentChange, type ReadRequest, type Sink, type TableFeatures } from "../../table.ts";
import { type S3Access, s3Access, uploadOptions } from "../s3/requests.ts";
import { S3Sink } from "../s3/sink.ts";
import { ExternalStream, type ExternalStreamArguments, registerExternalStreamType } from "../stream.ts";
import type { RestCatalog, TablePath } from "./catalog.ts";
import { Commits } from "./commit.ts";
import { TableFiles } from "./files.ts";
import type { TableMetadata } from "./metadata.ts";
import { ReadIcebergStep } from "./read.ts";
import { fieldIds } from "./schema.ts";

/** Tables in the format of Iceberg: files of Parquet in a bucket, and a catalog that knows which of them count. */

/** What a table needs of the database that it is in. */
export interface IcebergHome {
	/** Fails while the catalog cannot be reached. */
	catalog(): Promise<RestCatalog>;
	/** Where the catalog has the table with this name. */
	pathOf(name: ByteString): TablePath;
	/** The catalog gives keys for the files. */
	readonly givesKeys: boolean;
}

const homeOf = (database: Database | undefined): IcebergHome | undefined => (database as { readonly home?: IcebergHome } | undefined)?.home;

/** Milliseconds that keys count for, if the catalog does not say it, and before their end when new ones are asked for. */
const usualTime = 300_000;
const margin = 120_000;

/** How many files this server has begun. */
let started = 0;

export class IcebergStream extends ExternalStream {
	readonly kind = "IcebergExternalStream";
	readonly #access: S3Access;
	readonly #home: IcebergHome | undefined;

	constructor(given: Pick<ExternalStreamArguments, "id" | "metadata" | "settings" | "context">, home?: IcebergHome) {
		super(given);
		const { settings, context } = given;
		this.#home = home;
		const endpoint = settings.string("iceberg_storage_endpoint");
		if (endpoint === "") throw new DbError("ICEBERG_CATALOG_ERROR", "Storage endpoint was empty");
		const access = s3Access(endpoint, settings, context.engine, (message) => this.log(context, "warning", message));
		this.#access = home?.givesKeys ? { ...access, credentials: this.#givenKeys(access) } : access;
	}

	/** Those that the catalog gives, or the usual ones if it gives none. */
	#givenKeys({ credentials }: S3Access): () => Promise<AwsCredentials | undefined> {
		return remembered(async () => {
			const { credentials: given, credentialsEnd = Date.now() + usualTime + margin } = await this.#current();
			const value = given ?? (typeof credentials === "function" ? await credentials() : credentials);
			return { value, until: credentialsEnd - margin };
		});
	}

	get #place(): { home: IcebergHome; path: TablePath } {
		const home = this.#home;
		if (!home) throw new DbError("UNSUPPORTED", "Iceberg external stream can only be created in an Iceberg database");
		return { home, path: home.pathOf(this.id.name) };
	}

	/** What the catalog says of the table now. */
	async #current(): Promise<TableMetadata> {
		const { home, path } = this.#place;
		return (await home.catalog()).getTable(path);
	}

	override get features(): TableFeatures {
		return { ...super.features, streaming: false, trivialCount: true };
	}

	/** The settings are those of the database. */
	override async checkAlter(commands: readonly AlterCommand[]): Promise<void> {
		if (commands.every((command) => isCommentChange(command) || /_setting$/.test(command.kind))) return;
		throw new DbError("NOT_IMPLEMENTED", "Alter command '{}' is not supported by external stream");
	}

	override async alter(): Promise<void> {
		throw new DbError("NOT_IMPLEMENTED", "Iceberg: alterTable() is not supported");
	}

	override async countRows(): Promise<number | undefined> {
		const { snapshot } = await this.#current();
		return snapshot?.totals.records;
	}

	protected override formatSettings(context: QueryContext): FormatSettings {
		// Others cannot read texts that are only bytes to them.
		return changeFormatSettings(this.settings.formatSettings(context), { parquet: { stringAsString: true } });
	}

	#files({ settings, session }: QueryContext): TableFiles {
		return new TableFiles(this.#access, settings, session.client.interface === "background");
	}

	override read(request: ReadRequest): PlanStep {
		const { context } = request;
		this.#place;
		return new ReadIcebergStep({
			kind: this.kind,
			files: this.#files(context),
			rows: new FormatReading(this, request, "Parquet", this.formatSettings(context)),
			request,
			metadata: () => this.#current(),
			log: (message) => this.log(context, "warning", message),
		});
	}

	override async write(context: QueryContext): Promise<Sink> {
		const { settings } = context;
		const { home, path } = this.#place;
		const catalog = await home.catalog();
		const table = await catalog.getTable(path);
		const files = this.#files(context);
		const commits = new Commits({ catalog, path, files, settings, log: (message) => this.log(context, "warning", message) }, table);
		const folder = `${table.location}/data`;
		const { client, location, key: folderKey } = files.place(folder);
		return new S3Sink({
			client,
			location,
			nextKey: () => `${folderKey}/00000-${started++}-${randomUuid()}-0-00001.parquet`,
			header: this.metadata.columns.physical.map(({ name, type }) => ({ name, type })),
			format: "Parquet",
			settings: changeFormatSettings(this.formatSettings(context), {
				parquet: { fieldIds: fieldIds(table.schema), useCustomEncoder: true },
			}),
			compression: "none",
			upload: uploadOptions(settings),
			enough: settings.number("s3_min_upload_file_size"),
			patience: settings.number("s3_max_upload_idle_seconds"),
			checks: settings.bool("s3_check_objects_after_upload"),
			log: (message) => this.log(context, "error", message),
			finished: ({ key, rows, size }) => commits.add({ path: folder + key.slice(folderKey.length), rows, size }),
		});
	}
}

registerExternalStreamType("iceberg", {
	create: (given) => new IcebergStream(given, homeOf(given.context.engine.catalog.database(given.id.database))),
});
